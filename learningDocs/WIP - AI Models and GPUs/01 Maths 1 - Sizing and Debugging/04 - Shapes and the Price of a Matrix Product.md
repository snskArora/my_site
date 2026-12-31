#ai-infra

# Shapes and the Price of a Matrix Product

> [!abstract] What you will learn
> - How to read a shape such as `[32, 16, 4096, 128]` and calculate its memory.
> - What a matrix product does, and how many operations and bytes it costs.
> - Why a batch of 32 can take almost as long as a batch of 1.
> - Why the same arithmetic can be hundreds of times slower with a different loop.

## Summary

A model works with **tensors**: arrays of numbers with one or more dimensions. The list of their sizes is the **shape**. Multiply the sizes and the bytes per number, and you know the memory.

Almost all the work in a language model is one operation, the matrix product. Its price is simple. An `[m, k]` matrix times a `[k, n]` matrix costs about 2 x m x k x n operations.

More important than the operations alone is how many of them are done for each byte that is read. A matrix times one vector uses each number once, so the processor mostly waits for memory. A matrix times many vectors at once uses each number many times. That is the whole idea behind batching.

## Tensors and shapes

| Name | Dimensions | Example |
|---|---|---|
| Scalar | 0 | One number |
| Vector | 1 | `[4096]`: the numbers that describe one token |
| Matrix | 2 | `[12288, 4096]`: the weights of one layer |
| Tensor | any | `[32, 16, 4096, 128]`: a KV cache for a batch |

A shape has no names, so you need to know the order of the dimensions. In the last example it is often: 32 requests, 16 attention heads (parallel parts of a layer), 4,096 tokens, 128 numbers for each. The memory at 2 bytes per number:

```text
32 x 16 x 4,096 x 128 = 268,435,456 numbers
x 2 bytes             = 537 MB
```

> [!tip] Reading a shape in a log
> Look for numbers that you know from the config: vocabulary size, width of the model, number of heads. What remains is usually the batch size or the number of tokens. A dimension that changes from request to request is nearly always the tokens.

### The same numbers, seen differently

In memory a tensor is one long row of numbers. The shape and the **strides** (how many places to jump for the next element in each dimension) say how to read it:

```text
memory:   1 2 3 4 5 6

shape [2, 3], strides [3, 1]      shape [3, 2], strides [1, 3]
  1 2 3                             1 4
  4 5 6                             2 5
                                    3 6
```

The right side is the **transpose**: rows and columns swapped. Not one number was moved, only the strides changed. **Reshaping** is similar: `[32, 4096]` becomes `[32, 16, 256]` without copying, as long as the numbers stay in the same order.

This is cheap until somebody reads the numbers. Neighbours in the shape may now be far apart in memory, and that costs time, as the measurement below shows.

### Broadcasting, and its trap

If shapes differ, frameworks repeat the smaller tensor where it fits. Compare the shapes from the right. Two sizes fit if they are equal or if one of them is 1 or missing.

| Shapes | Result | Comment |
|---|---|---|
| `[32, 4096]` and `[4096]` | `[32, 4096]` | The vector is added to each row |
| `[32, 4096]` and `[32, 1]` | `[32, 4096]` | One value for each row |
| `[32, 4096]` and `[32]` | Error | 4096 and 32 do not fit |
| `[1000]` and `[1000, 1]` | `[1000, 1000]` | No error, but probably not what you wanted |

The last line is a classic. Somebody subtracts two lists of 1,000 results, one of them has an extra dimension, and a table with a million numbers appears without a warning. When memory use jumps for no visible reason, print the shapes.

## The dot product

Multiply two vectors element by element and add everything:

```text
[1, 2, 3] . [4, 5, 6] = 1x4 + 2x5 + 3x6 = 32
```

For vectors of similar length, the result says how well they agree in direction. Large and positive: they point the same way. Near zero: they have nothing to do with each other. Negative: they point in opposite directions. A model uses this constantly to ask "how relevant is this token for that one?".

The price: k multiplications and about k additions, so 2 x k operations.

## The matrix product

Every number of the result is one dot product: a row of the left matrix with a column of the right one.

```text
[m, k] x [k, n] = [m, n]
     ^     ^
     must be equal
```

There are m x n results, and each costs 2 x k operations:

```text
operations = 2 x m x k x n
```

### A layer of a model

A **linear layer** holds a matrix and multiplies every token's vector with it. Its number of parameters is the number of entries. One of them in Qwen3-8B has the shape `[12288, 4096]`:

- Parameters: 12,288 x 4,096 = 50.3 million, or 101 MB at 2 bytes.
- Operations for one token: 2 x 50.3 million = 101 million.

So each token costs two operations per parameter. The rule from [[01 - The Machine as a Black Box]] comes from here: a model consists mostly of such layers.

### Operations per byte

This ratio decides the speed. For an `[m, k]` matrix with 2 bytes per number and a batch of B vectors:

```text
bytes read     = 2 x m x k              (the matrix, once)
operations     = 2 x m x k x B
ratio          = B operations per byte
```

The matrix is read once for the whole batch. The small vectors are left out here. One vector gives 1 operation per byte, 32 vectors give 32.

What does a GPU need to be busy? The H100 SXM has 989.5 trillion operations per second and 3.35 trillion bytes per second, so about 295 operations per byte. With one vector it is far away from that. With 295 vectors both sides are balanced. It is the same number as the break-even in the first note, now with its reason.

> [!note] Why is a batch of 32 almost as fast as a batch of 1?
> Because reading the matrix takes most of the time in both cases. The extra arithmetic fits into the time in which the processor would otherwise wait. From the break-even on, each additional vector costs full price.

## Measured: one product, five ways

The program multiplies two matrices of 1,024 x 1,024 in FP32. Every version does the same 2.1 billion operations and gives the same result. Measured on a laptop processor with six cores:

| Version | Time | Speed | What changed |
|---|---|---|---|
| Naive | 5,416 ms | 0.4 GFLOP/s | Three loops as in the definition |
| Reordered | 83 ms | 26 GFLOP/s | Two loops swapped |
| Blocked | 75 ms | 29 GFLOP/s | Works in blocks that fit into the cache |
| Blocked, 6 threads | 23 ms | 95 GFLOP/s | All cores |
| Tuned library | 7.5 ms | 287 GFLOP/s | All of it, with code made for the processor |

GFLOP/s means billion operations per second. From the first to the last line it is a factor of about 700, for the same arithmetic.

**Why is the naive version so slow?** Its inner loop walks down a column of the second matrix. Neighbours in a column are 4,096 bytes apart, so almost every step fetches a new piece of memory and uses 4 of its 64 bytes. The distance is also a power of two, which makes many of these pieces compete for the same few places in the cache. And the compiler cannot use the vector instructions of the processor (one instruction for several numbers) as well.

**Why is swapping two loops enough?** The inner loop now walks along a row. All bytes that are fetched are used, and vector instructions work.

**Why does blocking bring so little here?** At this size the rows already use the cache quite well. Blocking gains more with larger matrices. A tuned library does it on several cache levels at once, and it copies blocks into a good order first.

The lesson carries over to GPUs directly: **the operation count tells you the minimum, and the way through memory decides how far you are from it.** The tuned library is the right choice in practice. Writing the slow versions shows what it does for you.

## Measured: the batch

The same program multiplies one 8,192 x 8,192 matrix (268 MB, far larger than the cache) with a growing batch of vectors.

| Batch | Total time | Time per vector |
|---|---|---|
| 1 | 44.9 ms | 44.9 ms |
| 4 | 40.8 ms | 10.2 ms |
| 16 | 41.6 ms | 2.6 ms |
| 32 | 68.3 ms | 2.1 ms |
| 64 | 77.4 ms | 1.2 ms |

Up to a batch of 16 the total time does not grow at all. After that it grows, but much more slowly than the batch. At 64 one vector costs 37 times less than alone.

> [!note] What this measurement does not show
> The library prepares the matrix by copying it into blocks, even for a single vector. So the time for batch 1 contains more than plain reading, and a routine made for single vectors would be faster. Single values varied by up to about a third between two runs. The shape of the curve is the result, not the exact times. A GPU shows the same shape at other sizes.

## The program

Create a project with `cargo new mm`, add `matrixmultiply = { version = "0.3", features = ["threading"] }` to the dependencies, and run it with `cargo run --release`. The naive version takes most of the running time, about 20 seconds.

```rust
use std::time::Instant;

fn filled(len: usize) -> Vec<f32> {
    (0..len).map(|i| ((i * 7919) % 1000) as f32 / 1000.0).collect()
}

fn naive(a: &[f32], b: &[f32], c: &mut [f32], n: usize) {
    for i in 0..n {
        for j in 0..n {
            let mut sum = 0.0;
            for k in 0..n {
                sum += a[i * n + k] * b[k * n + j];
            }
            c[i * n + j] = sum;
        }
    }
}

fn row(a: &[f32], b: &[f32], out: &mut [f32], n: usize) {
    for k in 0..n {
        for (o, bv) in out.iter_mut().zip(&b[k * n..(k + 1) * n]) {
            *o += a[k] * bv;
        }
    }
}

fn reordered(a: &[f32], b: &[f32], c: &mut [f32], n: usize) {
    for (ra, rc) in a.chunks(n).zip(c.chunks_mut(n)) {
        row(ra, b, rc, n);
    }
}

fn blocked(a: &[f32], b: &[f32], c: &mut [f32], n: usize) {
    let block = 64;
    for start in (0..n).step_by(block) {
        for (ra, rc) in a.chunks(n).zip(c.chunks_mut(n)) {
            for k in start..(start + block).min(n) {
                for (o, bv) in rc.iter_mut().zip(&b[k * n..(k + 1) * n]) {
                    *o += ra[k] * bv;
                }
            }
        }
    }
}

fn threaded(a: &[f32], b: &[f32], c: &mut [f32], n: usize) {
    let rows = n.div_ceil(6);
    std::thread::scope(|s| {
        for (pa, pc) in a.chunks(rows * n).zip(c.chunks_mut(rows * n)) {
            s.spawn(move || blocked(pa, b, pc, n));
        }
    });
}

fn library(a: &[f32], b: &[f32], c: &mut [f32], m: usize, k: usize, n: usize) {
    unsafe {
        matrixmultiply::sgemm(
            m, k, n, 1.0,
            a.as_ptr(), k as isize, 1,
            b.as_ptr(), n as isize, 1,
            0.0, c.as_mut_ptr(), n as isize, 1,
        );
    }
}

fn best(mut f: impl FnMut()) -> f64 {
    (0..3).map(|_| { let t = Instant::now(); f(); t.elapsed().as_secs_f64() })
        .fold(f64::MAX, f64::min)
}

fn main() {
    let n = 1024;
    let (a, b) = (filled(n * n), filled(n * n));
    let ops = 2.0 * (n as f64).powi(3);
    let mut check = vec![0.0; n * n];
    naive(&a, &b, &mut check, n);
    let kinds: [(&str, &dyn Fn(&mut [f32])); 5] = [
        ("naive", &|c| naive(&a, &b, c, n)),
        ("reordered", &|c| reordered(&a, &b, c, n)),
        ("blocked", &|c| blocked(&a, &b, c, n)),
        ("6 threads", &|c| threaded(&a, &b, c, n)),
        ("library", &|c| library(&a, &b, c, n, n, n)),
    ];
    for (name, f) in kinds {
        let mut c = vec![0.0; n * n];
        let t = best(|| { c.fill(0.0); f(&mut c) });
        let ok = c.iter().zip(&check).all(|(x, y)| (x - y).abs() <= 1e-3 * y.abs());
        println!("{name:<10} {:8.1} ms {:7.1} GFLOP/s  same result: {ok}", t * 1e3, ops / t / 1e9);
    }

    let big = 8192;
    let w = filled(big * big);
    println!("\nweights {} MB", big * big * 4 / 1_000_000);
    for batch in [1, 2, 4, 8, 16, 32, 64] {
        let x = filled(big * batch);
        let mut y = vec![0.0; big * batch];
        let t = best(|| library(&w, &x, &mut y, big, big, batch));
        println!("batch {batch:>2} {:7.1} ms, {:6.2} ms per item", t * 1e3, t * 1e3 / batch as f64);
    }
}
```

## Assumptions and limits

- The count of 2 x m x k x n is exact enough for sizing. There are methods with fewer multiplications for very large matrices, but they are not the normal case in model servers.
- "The matrix is read once per batch" assumes that inputs and outputs are small beside it. That is true for weights. It is not true for attention, where both sides grow with the text. See [[05 - Counting a Whole Model]].
- Peak speed needs fitting shapes. Very small or oddly sized matrices reach less.

## Problems

1. How much memory does a tensor `[8, 32, 2048, 64]` need in FP16?
2. A log says `mat1 and mat2 shapes cannot be multiplied (32x4096 and 1024x4096)`. What is probably wrong?
3. How many operations does `[2000, 4096]` times `[4096, 12288]` cost? How long does it take at 500 trillion operations per second?
4. A layer has the shape `[8192, 8192]` at 2 bytes. How many bytes are read, and how many operations are done, for a batch of 1 and a batch of 100?
5. A card has 200 trillion operations per second and 1 TB/s. From which batch size on is the arithmetic the limit?
6. The weights are stored with 1 byte instead of 2, and the operations stay the same. What happens to the break-even batch size of problem 5?
7. `errors = predictions - targets` with the shapes `[50000]` and `[50000, 1]` in FP32 ends with "out of memory". Why?
8. Two programs do the same number of operations, but one is ten times slower. Name three possible reasons.

> [!success]- Solutions
> 1. 8 x 32 x 2,048 x 64 = 33.6 million numbers, x 2 bytes = 67 MB.
> 2. The inner sizes are 4096 and 1024 and must be equal. The second matrix is probably transposed: `[4096, 1024]` would fit.
> 3. 2 x 2,000 x 4,096 x 12,288 = 201 billion operations. 201 billion / 500 trillion = 0.4 ms.
> 4. 8,192 x 8,192 x 2 = 134 MB in both cases. The operations are 134 million and 13.4 billion. The bytes stay the same, the operations grow by 100.
> 5. The card needs 200 operations per byte. With 2 bytes per number the ratio equals the batch size, so from about 200 on.
> 6. It falls to about 100. Each byte now carries one whole number instead of half a number, so the ratio is 2 x B.
> 7. Broadcasting makes a table of 50,000 x 50,000 = 2.5 billion numbers, 10 GB in FP32. Remove the extra dimension first.
> 8. A bad order of memory access, no use of vector instructions or of all cores, copying between formats or devices, very small pieces of work, or a larger number format than needed. Any three.

## Sources

- [How To Scale Your Model: All About Rooflines](https://jax-ml.github.io/scaling-book/roofline), for operations against bytes in a matrix product
- Horace He, [Making Deep Learning Go Brrrr From First Principles](https://horace.io/brrr_intro.html), for waiting on memory
- NumPy, [Broadcasting](https://numpy.org/doc/stable/user/basics.broadcasting.html)
- The Rust library [matrixmultiply](https://docs.rs/matrixmultiply/latest/matrixmultiply/)
- NVIDIA, [H100 product page](https://www.nvidia.com/en-us/data-center/h100/)
- Own measurement, 2026-12-31, best of three runs for each value

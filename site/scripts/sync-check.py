#!/usr/bin/env python3
"""Check the vault sync's markdown handling against remark (the site's parser) on generated notes.

Checks: (1) the sync and remark agree, line by line, on what is code, a table, an HTML block or text;
(2) after scrubbing, no private name or comment text is left outside code in what remark parses, and
whether the backstop would have stopped the ones that are; (3) scrubbing never changes code;
(4) scrubbing never changes block structure; (5) notes with nothing to scrub are published byte-identical.

Usage: python3 scripts/sync-check.py [--vault ~/Documents/notes] [--count 2000] [--seed 1]
Runs locally only; it imports the vault's sync.py by path.
"""
import argparse, json, os, random, re, subprocess, sys, tempfile
from collections import Counter
from pathlib import Path

MAXDEPTH = 3
INDENTS = ["", " ", "  ", "   ", "    ", "\t", "\t\t", "  \t"]
def leaf(rng):
    kind = rng.choice(["para", "para", "fence", "fence", "tilde", "indented", "heading", "html", "thematic", "lazy", "openfence"])
    if kind == "para": return [rng.choice(["text one", "more [x](y)", "a `code` span", "word"]) for _ in range(rng.randint(1, 3))]
    if kind == "lazy": return ["para start", "\x00lazy line"]
    if kind == "fence": return ["```" + rng.choice(["", "bash", "x`y"]), rng.choice(["code [[ -f x ]]", "> not quote", "- not item", "    deep"]), "```"]
    if kind == "tilde": return ["~~~~", "code", rng.choice(["~~~", "~~~~", "~~~~~"])]
    if kind == "openfence": return ["```", "unclosed code"]
    if kind == "indented": return ["", "    indented code", "    more"]
    if kind == "heading": return [rng.choice(["# Head", "## Head #", "Setext", "==="])]
    if kind == "html": return [rng.choice(["<div>", "<leader>", "<pre>", "<!DOCTYPE x>"]), "inside ```", "</div>" if rng.random() < .5 else ""]
    return [rng.choice(["***", "- - -", "___"])]

def container(rng, depth):
    if depth >= MAXDEPTH or rng.random() < 0.35:
        return leaf(rng)
    kind = rng.choice(["quote", "bullet", "ordered", "nested", "footnote"])
    inner = []
    for _ in range(rng.randint(1, 3)):
        inner += container(rng, depth + 1)
        if rng.random() < 0.4: inner.append("")
    lines = []
    if kind == "quote":
        marker = rng.choice([">", "> ", " >", ">\t", ">  "])
        return [(marker + l if not l.startswith("\x00") else l) if (l or rng.random() < .5) else l for l in inner]
    if kind == "footnote":
        first, cont = "[^n]: ", rng.choice(["    ", "\t", "  "])
    elif kind == "ordered":
        n = rng.choice(["1.", "2.", "10)", "1)"])
        first, cont = n + rng.choice([" ", "  ", "\t"]), " " * (len(n) + 1)
    else:
        m = rng.choice(["-", "*", "+"])
        gap = rng.choice([" ", "  ", "   ", "\t"])
        first = m + gap
        cont = rng.choice([" " * len((m + gap).expandtabs(4)), "\t", "  ", "    "])
    for i, l in enumerate(inner):
        if l.startswith("\x00"): lines.append(l); continue
        if i == 0: lines.append(first + l)
        elif l == "": lines.append("")
        else: lines.append(cont + l)
    return lines

def doc(rng):
    lines = []
    for _ in range(rng.randint(1, 4)):
        lines += container(rng, 0)
        if rng.random() < 0.6: lines.append("")
    return "\n".join(l.replace("\x00", "") for l in lines) + "\n"


PUBLIC_FILES = ["posts/A.md", "posts/img/p.png", "posts/sub/B.md"]
PRIVATE_FILES = ["private/Zq Hidden.md", "private/Zqn.md", "private/Zq.png", "Work/Zqx (2024) Plan.md", "Work/Zq's Raise.md"]
MARKERS = ("Zq", "Qcm")

WORDS = ["notes", "setup worked", "the cluster", "a quick fix", "50% done", "C# and F#", "x * y", "_under_", "**bold**",
         "~~old~~", "==mark==", "#tag", "a <b> c", "<span>x</span>", "1. not a list", "a\\|b", "\\[not a link]", "tail  "]
PUBLIC_REFS = ["[[B]]", "[[B#H|alias]]", "[[#Local]]", "![[p.png|300]]", "[ok](sub/B.md)", "[w](https://example.com/a_(b))",
               "<https://example.com>", "[top](#h)", "[ok][okr]", "![i](img/p.png)", "https://example.com/x"]
PRIVATE_REFS = ["[[Zq Hidden]]", "[[Zqn]]", "[[Zqn|alias]]", "[[private/Zq Hidden#Part|x]]", "![[Zq.png]]", "![[Zq.png|200]]",
                "[x](../private/Zq%20Hidden.md)", "[x](<../private/Zq Hidden.md>)", "![i](../private/Zq.png)",
                "[x](../Work/Zqx%20(2024)%20Plan.md)", "[x](../private/Zqn.md \"t\")", "[x][zr]",
                "obsidian://open?vault=notes&file=Work%2FZqx%20(2024)%20Plan", "obsidian://open?vault=notes&file=Work%2FZq's%20Raise",
                "<obsidian://open?vault=notes&file=private%2FZqn>", "file:///home/me/notes/private/Zqn.md",
                '<a href="../private/Zqn.md">x</a>', "<img src='../private/Zq.png'>", '<a title="a>b" href="../private/Zq.png">x</a>']
CODE_SPANS = ["`kubectl get pods`", "``a ` b``", "`[[ -f x ]]`", "`printf %%s`", "`a \\| b`", "`x`", "`a | b`", "`<!-- x -->`"]
CODE_SPANS_PRIVATE = ["`[[Zqn]]`", "`see [[Zq Hidden]]`"]
STRAY = ["the ` key", "a \\` escaped", "``"]
MULTI_CODE = ["`printf %%s\nx`", "``a %% b\nc``", "`<!-- x\ny`", "`a\n%% b`", "`x %%\n\ny`", "`a %% b\nc %% d`"]
COMMENTS = ["%% Qcm aside %%", "<!-- Qcm -->", "%%Qcm%%"]
MULTI_COMMENTS = ["%% Qcm start\nQcm end %%", "<!-- Qcm\nQcm -->", "%% Qcm\n\nQcm %%"]
CODE_LINES = ["kubectl get pods", "if [[ -f x ]]; then echo; fi", "[[services]]", "%% mermaid comment", "- name: x",
              "> not a quote", "| a | b |", "<div>", "printf '%%s\\n'", "    deep", "x = `y`"]
CODE_LINES_PRIVATE = ["see [[Zq Hidden]]", "cat [x](../private/Zqn.md)"]


class Options:
    def __init__(self, refs, comments):
        self.refs, self.comments = refs, comments


def inline(rng, opts, short=False, multiline=True):
    pool = WORDS * 2 + PUBLIC_REFS + CODE_SPANS + STRAY
    if opts.refs:
        pool += PRIVATE_REFS * 2 + CODE_SPANS_PRIVATE
    if multiline:
        pool += MULTI_CODE
    if opts.comments:
        pool += COMMENTS * 2 + (MULTI_COMMENTS if multiline else [])
    pieces = [rng.choice(pool) for _ in range(rng.randint(1, 3 if short else 6))]
    text = ""
    for piece in pieces:
        text += ("" if not text else ("\n" if multiline and not short and rng.random() < 0.2 else " ")) + piece
    return text


def paragraph(rng, opts):
    lines = inline(rng, opts).split("\n")
    return [lines[0]] + [("\x00" if rng.random() < 0.15 else "") + l for l in lines[1:]]


def fence(rng, opts):
    tick = rng.choice(["```", "````", "~~~"])
    pool = CODE_LINES + (CODE_LINES_PRIVATE if opts.refs else [])
    body = [rng.choice(pool) for _ in range(rng.randint(1, 3))]
    return [tick + rng.choice(["", "bash", "yaml", "md", "mermaid"])] + body + ([tick] if rng.random() > 0.03 else [])


def table(rng, opts):
    cols, outer = rng.randint(2, 3), rng.random() < 0.8
    row = lambda cells: f"| {' | '.join(cells)} |" if outer else " | ".join(cells)
    lines = [row([rng.choice(["Key", "Name", "Notes"]) for _ in range(cols)]), row([rng.choice(["---", ":--", "--:", ":-:"]) for _ in range(cols)])]
    escape = rng.random() < 0.8
    cell = lambda: re.sub(r"\[\[[^\]]*\]\]", lambda m: m.group(0).replace("|", "\\|") if escape else m.group(0), inline(rng, opts, short=True, multiline=False))
    return lines + [row([cell() for _ in range(cols)]) for _ in range(rng.randint(1, 3))]


def html_block(rng, opts):
    r = rng.random()
    if r < 0.3:
        body = inline(rng, opts, multiline=False)
        return ["<details>", "<summary>Notes</summary>"] + (["", body, "", "</details>"] if rng.random() < 0.5 else [body, "</details>"])
    if r < 0.5:
        return ['<div class="x">', inline(rng, opts, multiline=False), "</div>"]
    if r < 0.6 and opts.comments:
        return ["<!--", "Qcm multi", "-->"]
    if r < 0.7:
        return ["<pre>", rng.choice(CODE_LINES), "</pre>"]
    return [rng.choice(['<img src="img/p.png">', '<a href="sub/B.md">b</a>'] + (['<a href="../private/Zqn.md">x</a>'] if opts.refs else []))]


def heading(rng, opts):
    text = inline(rng, opts, short=True, multiline=False)
    if rng.random() < 0.75:
        return ["#" * rng.randint(1, 4) + " " + text]
    return [text, rng.choice(["===", "---"])]


def definitions(rng, opts):
    pool = ["[okr]: sub/B.md", '[web]: https://example.com "Title"']
    if opts.refs:
        pool += ["[zr]: ../private/Zq%20Hidden.md", "[zr]: <../private/Zq Hidden.md>", '[zr]: ../private/Zq.png\n  "multi\n  title"']
    lines = []
    for i in range(rng.randint(1, 3)):
        indent = rng.choice(["", "", " ", "   "]) if i == 0 else rng.choice(["", "    ", "\t", "  "])
        lines += [indent + part for part in rng.choice(pool).split("\n")]
    return lines


def footnote(rng, opts):
    lines = ["[^1]: " + inline(rng, opts, multiline=False)]
    if rng.random() < 0.5:
        lines += (["", "    "] if rng.random() < 0.5 else ["    "])
        lines[-1] += inline(rng, opts, multiline=False)
    return lines


def list_block(rng, opts, depth):
    ordered, lines = rng.random() < 0.3, []
    for n in range(rng.randint(1, 3)):
        marker = f"{n + 1}{rng.choice('.)')}" if ordered else rng.choice("-*+")
        first = marker + rng.choice([" ", " ", " ", "  ", "\t"])
        cont = rng.choice([" " * len(first.expandtabs(4))] + (["\t"] if len(first.expandtabs(4)) == 4 else []))
        inner = blocks(rng, opts, depth + 1)
        while inner and not inner[0]:
            inner.pop(0)
        if inner and not ordered and rng.random() < 0.2:
            inner[0] = rng.choice(["[ ] ", "[x] "]) + inner[0]
        for i, l in enumerate(inner):
            lines.append(l if l.startswith("\x00") else (first + l if i == 0 else (cont + l if l else "")))
    return lines


def quote(rng, opts, depth):
    lines = [rng.choice(["> [!note] Title", "> [!warning]- Folded", "> " + inline(rng, opts, short=True, multiline=False)])]
    for l in blocks(rng, opts, depth + 1):
        lines.append(l if l.startswith("\x00") else ("> " + l if l else rng.choice([">", ">", ""])))
    return lines


def block(rng, opts, depth):
    r = rng.random()
    if depth < 3 and r < 0.16:
        return list_block(rng, opts, depth)
    if depth < 3 and r < 0.26:
        return quote(rng, opts, depth)
    for limit, make in ((0.40, paragraph), (0.50, fence), (0.57, table), (0.64, html_block), (0.71, heading), (0.77, definitions)):
        if r < limit:
            return make(rng, opts)
    if r < 0.81:
        return footnote(rng, opts)
    if r < 0.85:
        return ["", "    " + rng.choice(CODE_LINES), "    " + rng.choice(CODE_LINES)]
    if r < 0.88:
        return [rng.choice(["***", "---", "- - -"])]
    return paragraph(rng, opts)


def blocks(rng, opts, depth):
    out = []
    for _ in range(rng.randint(1, 4)):
        out += block(rng, opts, depth)
        if rng.random() < 0.7:
            out.append("")
    return out


def note(rng, opts):
    lines = []
    if rng.random() < 0.2:
        lines += ["---", "title: Notes", "tags: [a, b]"] + (['related: "[[Zq Hidden]]"', 'source: "[x](../private/Zq.png)"'] if opts.refs else []) + ["---"]
    lines += blocks(rng, opts, 0)
    text = "\n".join(l.replace("\x00", "") for l in lines) + "\n"
    r = rng.random()
    if r < 0.1:
        text = text.replace("\n", "\r\n")
    elif r < 0.13 and text.count("\n") > 2:
        breaks = [m.start() for m in re.finditer("\n", text)][:-1]
        at = rng.choice(breaks)
        text = text[:at] + "\r" + text[at + 1:]
    return text


def probe(docs):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
        json.dump(docs, handle)
    try:
        out = subprocess.run(["node", "scripts/remark-probe.mjs", handle.name], cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, check=True).stdout
    finally:
        os.unlink(handle.name)
    return json.loads(out)


def parity(sync, text, remark):
    records = [r for r in sync.parse(text)[0] if r["kind"] != "frontmatter"]
    front = sync.FRONTMATTER.match(text)
    body = text[front.end():] if front else text
    lines = [l for l in sync.LINE_BREAK.split(body) if l]
    if len(records) != len(lines):
        return f"{len(records)} records for {len(lines)} lines"
    for number, (record, line) in enumerate(zip(records, lines), start=1):
        theirs = remark["lines"].get(str(number))
        mine = record["kind"]
        if not re.sub(r"[\s>]", "", line) or re.fullmatch(r"\s*(?:(?:[-*+]|\d+[.)]|\[\^\w+\]:)\s*)+", line.replace(">", "")):
            continue
        if (mine if mine != "prose" else None) != theirs:
            return f"line {number}: sync {mine}, remark {theirs or 'text'}"
    return None


def evaluate(sync, items, resolver, private):
    """items: [(kind, text)] with kind nested, plain, refs or both. Returns {index: [(check, detail, output)]}."""
    warned = [[] for _ in items]
    scrubbed = [sync.scrub(text, "posts/A.md", resolver, warned[i], private) if kind != "nested" else text for i, (kind, text) in enumerate(items)]
    inputs = [text for _, text in items]
    remark = probe(inputs + scrubbed)
    before, after = remark[: len(items)], remark[len(items):]
    results = {}
    for i, ((kind, text), out) in enumerate(zip(items, scrubbed)):
        found = []
        if "Qcm" in before[i]["uncommented"] or "Qcm" in re.sub(r"%%[\s\S]*?(?:%%|$)|<!--[\s\S]*?(?:-->|$)", "", text):
            continue
        if any("Qcm" in c for c in before[i]["code"] + before[i]["inline"]):
            continue
        if kind in ("plain", "refs") and ("%%" in before[i]["exposed"] or "<!--" in before[i]["exposed"]):
            kind = "both"
        if kind in ("nested", "plain", "refs"):
            problem = parity(sync, text, before[i])
            if problem:
                found.append(("1. block parity" + (" (nested containers)" if kind == "nested" else " (notes)"), problem, None))
        if kind == "plain" and out != text and not warned[i]:
            found.append(("5. byte identity", "changed", out))
        if kind == "refs":
            if before[i]["code"] != after[i]["code"]:
                found.append(("3. code unchanged", "code blocks differ", out))
            elif Counter(after[i]["inline"]) - Counter(before[i]["inline"]):
                found.append(("3. code unchanged", f"inline code differs: {sorted((Counter(after[i]['inline']) - Counter(before[i]['inline'])).elements())}", out))
            b, c = before[i]["blocks"], after[i]["blocks"]
            if b != c:
                k = next((j for j, (x, y) in enumerate(zip(b, c)) if x != y), min(len(b), len(c)))
                found.append(("4. structure unchanged", f"block {k}: {b[k:k + 2]} became {c[k:k + 2]}", out))
        if kind in ("refs", "both"):
            visible = after[i]["exposed"] + "\n" + after[i]["front"].replace("Qcm", "")
            exposed = [m for m in MARKERS if m in visible]
            if exposed:
                stopped = sync.leaks(out, "posts/A.md", resolver, private)
                line = next(l for l in visible.split("\n") if any(m in l for m in exposed))
                records = sync.parse(text)[0] if kind != "nested" else []
                kept = "\n".join(r["content"] for r in records if r["kind"] in ("prose", "html", "table"))
                if exposed == ["Qcm"] and "Qcm" in kept:
                    check = "2c. comment pairing read differently by Obsidian's rule (informational)"
                else:
                    check = "2b. private text kept, backstop stopped the sync" if stopped and "Qcm" not in exposed else "2a. PRIVATE TEXT PUBLISHED"
                found.append((check, f"exposed {line!r}", out))
        if found:
            results[i] = found
    return results


REFERENCE = re.compile(r"!?\[\[[^\]\n]*\]\]|\]\(\s*(?:<[^>\n]*>|(?:[^\s()]|\([^\s()]*\))*)|(?m:^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?\[[^\]\n]+\]:[ \t]*(?:<[^>\n]*>|[^<\s]\S*))"
                       r"|<[A-Za-z][\w+.-]*:[^\s<>]*>|<[A-Za-z][^<>]*>|(?:obsidian|file)://[^\s<>\"`]*")


def well_formed(text):
    """Private names only inside reference syntax. Comment text counts only where comments hide it whether code or comments are read first (see evaluate)."""
    return "Zq" not in REFERENCE.sub("", text)


def minimise(sync, kind, text, check, resolver, private):
    """Delete lines, then words, while the same check keeps failing."""
    def still(candidates):
        results = evaluate(sync, [(kind, c) for c in candidates], resolver, private)
        return next((candidates[i] for i in sorted(results) if any(f[0] == check for f in results[i])), None)

    for splitter in (lambda t: re.split(r"(?<=\n)|(?<=\r)(?!\n)", t), lambda t: re.split(r"(?<= )", t)):
        while True:
            parts = [p for p in splitter(text) if p]
            candidates = ["".join(parts[:j] + parts[j + 1:]) for j in range(len(parts))]
            smaller = still([c for c in candidates if c.strip() and well_formed(c)])
            if smaller is None:
                break
            text = smaller
    return text


def show(text):
    return "  | " + text.replace("\r", "\\r").replace("\t", "→").replace("\n", "\n  | ")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vault", type=Path, default=Path(os.environ.get("VAULT_DIR", "~/Documents/notes")).expanduser())
    parser.add_argument("--count", type=int, default=2000)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--show", type=int, default=1, help="minimised examples to print per failing check")
    args = parser.parse_args()
    sys.path.insert(0, str(args.vault / ".github" / "sync"))
    sys.dont_write_bytecode = True
    import sync
    global MAXDEPTH
    rng = random.Random(args.seed)
    resolver = sync.Resolver(PUBLIC_FILES)
    private = sync.PrivateNames(PRIVATE_FILES)

    items = []
    for depth in (1, 2, 3, 4):
        MAXDEPTH = depth
        items += [("nested", doc(rng)) for _ in range(args.count // 4)]
    MAXDEPTH = 3
    items += [("plain", note(rng, Options(False, False))) for _ in range(args.count)]
    items += [("refs", note(rng, Options(True, False))) for _ in range(args.count)]
    items += [("both", note(rng, Options(True, True))) for _ in range(args.count)]
    items = [(kind, text) for kind, text in items if well_formed(text)]
    results = evaluate(sync, items, resolver, private)

    by_check = {}
    for i, found in results.items():
        for check, detail, output in found:
            by_check.setdefault(check, []).append(i)
    total = 0
    for check in sorted(by_check):
        cases = by_check[check]
        if not check.startswith(("2b", "2c")):
            total += len(cases)
        print(f"{check}: {len(cases)}")
        seen = set()
        for i in cases:
            if len(seen) >= args.show:
                break
            kind, text = items[i]
            small = minimise(sync, kind, text, check, resolver, private)
            if small in seen:
                continue
            seen.add(small)
            detail = next(f for f in evaluate(sync, [(kind, small)], resolver, private).get(0, []) if f[0] == check)
            print(f"  {detail[1]}")
            print(show(small))
            if detail[2] is not None:
                print("  output:")
                print(show(detail[2]))
    print(f"checked {len(items)} generated notes")
    print("no problems found" if not total else f"{total} problems")
    sys.exit(1 if total else 0)


if __name__ == "__main__":
    main()

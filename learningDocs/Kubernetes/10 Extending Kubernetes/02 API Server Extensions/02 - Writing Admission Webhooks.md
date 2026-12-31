#kubernetes #extending #security

# Writing Admission Webhooks

> [!abstract] What you will learn
> - How to build a complete webhook twice: with the standard library, so that every byte of the protocol is visible, and with controller-runtime.
> - What the API server really sends and accepts, shown with a captured request and response.
> - Which JSON Patch mistakes fail loudly, and which ones silently change the wrong thing.
> - What a slow, dead, crashed or badly certified webhook does to a write, with the real error messages and times.
> - How to do the availability arithmetic, and how to avoid a webhook that blocks its own repair.
> - How to rotate certificates and replace replicas without losing a write.
> - How a webhook can know that its caller is the API server.
> - When a CEL policy does the same job without a server, shown with the same rule written both ways.

## Summary

An **admission webhook** is an HTTPS server that the API server asks before it stores an object. [[05 - Admission Control, Webhooks and CEL Policies]] explains the mechanism: when the call happens, which requests match, what `failurePolicy` covers. This chapter is about the other side of the connection, the server that you write and operate.

The code for the handler is short. Most of the work is in five decisions around it:

1. **An error is not a refusal.** "I cannot judge this" must leave the server as an HTTP error, so that `failurePolicy` can decide. "I refuse this" must leave it as `allowed: false`. controller-runtime mixes the two in some cases.
2. **A patch is applied to exactly the object you were sent.** Wrong assumptions about missing maps, list positions or defaults lead to HTTP 500 or, worse, to a silent change of the wrong field.
3. **You may be called twice for one object.** A mutation must leave its own result alone.
4. **You are now part of the write path.** The availability of every matching write is at most the availability of your server, its certificate and the network in between.
5. **You must be repairable without your own approval.** That concerns your namespace, your certificate and everything you need in order to start.

If the rule only needs the object itself, a CEL policy has none of these problems. The last third of the chapter compares both.

### What was run

Everything here was compiled and tested. All output is real, shortened only where the text says so.

| Item | Version or value |
|---|---|
| API server and etcd | kube-apiserver v1.38.0, etcd 3.7.3, started by envtest on 127.0.0.1 |
| Go libraries | `k8s.io/api`, `apimachinery`, `client-go` v0.38.0; controller-runtime v0.25.3 |
| Go | 1.27.4 |
| Machine | Laptop, AMD Ryzen 7 7445HS, 14 GiB of memory, Linux 6.12, shared with other work |
| Tests | 26 test functions with their subtests, all passing. A second run with the race detector passed too |

controller-runtime v0.25.3 declares `k8s.io/*` v0.37.0. The packages used here compile and pass these tests with v0.38.0. The project does not promise this combination ([[04 - Writing Controllers with controller-runtime]]), so for production keep the versions from its own `go.mod`.

**Not run:** a real cluster. envtest has no Service network, no kubelet and no controllers. The Service, the DNS name in the certificate, the update of a mounted Secret and the Deployment itself were not exercised. The manifests were only sent to the API server with strict field validation.

## The example: an image guard

The platform team wants two things for Pods in normal namespaces:

- Images from Docker Hub are pulled through the company's mirror. The user writes `nginx:1.29`, and the Pod gets `registry.example.com/mirror/docker.io/library/nginx:1.29`. This is a **mutating** webhook.
- Every image comes from `registry.example.com/` and has a fixed tag or a digest. Everything else is refused. This is a **validating** webhook.

The pair follows the documented pattern: the mutation fails open, and a check of the final state fails closed. If the mirror webhook is down, `nginx:1.29` stays unchanged, and the validating webhook refuses it with a clear message.

```mermaid
flowchart LR
  U["Client or controller"] --> A["API server"]
  A -- "1. POST /mutate" --> W["Image guard"]
  W -- "JSON Patch" --> A
  A -- "2. type validation" --> A
  A -- "3. POST /validate" --> W
  W -- "allowed or refused" --> A
  A -- "4. store" --> E["etcd"]
```

### The rule, without any admission code

The rule is a separate package. It can be tested in milliseconds without an API server, and both webhook versions use it.

```go
// Registry is the only registry that Pods may pull from.
const Registry = "registry.example.com/"

// Ref is one image in a Pod, with the JSON Pointer that leads to it.
type Ref struct {
	Name, Image, Path string
}

// Refs lists the images of all containers, of all three kinds.
func Refs(spec *corev1.PodSpec) []Ref {
	var refs []Ref
	for i, c := range spec.InitContainers {
		refs = append(refs, Ref{c.Name, c.Image, fmt.Sprintf("/spec/initContainers/%d/image", i)})
	}
	for i, c := range spec.Containers {
		refs = append(refs, Ref{c.Name, c.Image, fmt.Sprintf("/spec/containers/%d/image", i)})
	}
	for i, c := range spec.EphemeralContainers {
		refs = append(refs, Ref{c.Name, c.Image, fmt.Sprintf("/spec/ephemeralContainers/%d/image", i)})
	}
	return refs
}

// VolumeRefs lists the images that are mounted as volumes.
func VolumeRefs(spec *corev1.PodSpec) []Ref {
	var refs []Ref
	for i, v := range spec.Volumes {
		if v.Image != nil {
			refs = append(refs, Ref{v.Name, v.Image.Reference, fmt.Sprintf("/spec/volumes/%d/image/reference", i)})
		}
	}
	return refs
}

// Mirror returns the address of a Docker Hub image in our own mirror.
// It reports false for every other image, also for one that it has already changed.
func Mirror(image string) (string, bool) {
	full := Normalize(image)
	if !strings.HasPrefix(full, "docker.io/") {
		return image, false
	}
	return Registry + "mirror/" + full, true
}

// Check returns the reason why an image is refused, or "".
func Check(image string) string {
	if !strings.HasPrefix(image, Registry) {
		return fmt.Sprintf("image %q is not from %s", image, Registry)
	}
	if strings.Contains(image, "@") {
		return ""
	}
	name := image[strings.LastIndex(image, "/")+1:]
	_, tag, _ := strings.Cut(name, ":")
	if tag == "" || tag == "latest" {
		return fmt.Sprintf("image %q needs a fixed tag or a digest", image)
	}
	return ""
}

// CheckPod checks the images that the request brings in.
// Images that the stored Pod already has are not judged again.
func CheckPod(pod, old *corev1.Pod) []string {
	var before corev1.PodSpec
	if old != nil {
		before = old.Spec
	}
	var problems []string
	judge := func(kind string, refs, known []Ref) {
		for _, ref := range refs {
			if slices.ContainsFunc(known, func(k Ref) bool { return k.Image == ref.Image }) {
				continue
			}
			if p := Check(ref.Image); p != "" {
				problems = append(problems, fmt.Sprintf("%s %q: %s", kind, ref.Name, p))
			}
		}
	}
	judge("container", Refs(&pod.Spec), Refs(&before))
	judge("volume", VolumeRefs(&pod.Spec), VolumeRefs(&before))
	return problems
}
```

Why it looks like this:

- **`Registry` ends in a slash.** Without it, `registry.example.community/web:1` would pass a prefix check.
- **`Refs` visits three lists, and `VolumeRefs` a fourth.** Init containers and ephemeral containers also pull images, and since v1.36 a volume can be an image too (`spec.volumes[].image`, stable and always on, [[01 - Volumes and Ephemeral Storage]]). Forgetting one of them leaves a gap. The `Path` is the JSON Pointer that a patch needs later. Image volumes are only checked and not sent to the mirror, so a Docker Hub image in a volume is refused.
- **`Mirror` compares the full name.** `Normalize`, not shown, turns `nginx` into `docker.io/library/nginx`, because a short name hides the registry. An image that is already in the mirror starts with `registry.example.com/`, so `Mirror` leaves it alone. That makes the mutation idempotent.
- **`Check` looks for the tag after the last slash**, since a registry can contain a colon: `registry.example.com:5000/web`.
- **`CheckPod` does not judge images that the stored Pod already has.** Without this, changing one image of an older Pod would be refused because of another image that was there before. If the webhook is called for every update, even a label change or the removal of a finalizer would fail. A new rule should apply to what a request brings in, not to history.

## Version 1: the standard library

This version uses `net/http`, `encoding/json` and the Go types from `k8s.io/api`. Those types bring `k8s.io/apimachinery` with them, for example for `metav1.Status`.

### The envelope

```go
// maxBody fits an old and a new object of 3 MiB each, plus the envelope.
const maxBody = 7 << 20

// Handler judges one request. An error means "I cannot judge", not "I refuse".
type Handler func(ctx context.Context, req *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error)

// Review wraps a Handler in the AdmissionReview protocol.
func Review(h Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "use POST", http.StatusMethodNotAllowed)
			return
		}
		if ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); ct != "application/json" {
			http.Error(w, "want application/json", http.StatusUnsupportedMediaType)
			return
		}

		var in admissionv1.AdmissionReview
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody)).Decode(&in); err != nil {
			http.Error(w, "cannot read the AdmissionReview", http.StatusBadRequest)
			return
		}
		if in.APIVersion != "admission.k8s.io/v1" || in.Kind != "AdmissionReview" || in.Request == nil {
			http.Error(w, "want an admission.k8s.io/v1 AdmissionReview with a request", http.StatusBadRequest)
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), budget(r))
		defer cancel()
		resp, err := h(ctx, in.Request)
		if err != nil {
			slog.Error("cannot judge", "uid", in.Request.UID, "err", err)
			http.Error(w, "image guard: "+err.Error(), http.StatusInternalServerError)
			return
		}

		resp.UID = in.Request.UID
		out := admissionv1.AdmissionReview{TypeMeta: in.TypeMeta, Response: resp}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(out); err != nil {
			slog.Error("cannot send the answer", "uid", resp.UID, "err", err)
		}
	})
}

// budget leaves a fifth of the API server's timeout for the way back.
func budget(r *http.Request) time.Duration {
	d, err := time.ParseDuration(r.URL.Query().Get("timeout"))
	if err != nil || d <= 0 {
		d = 10 * time.Second
	}
	return d * 4 / 5
}
```

Line by line, the parts that matter:

- **POST and content type.** The API server always sends a `POST` with `application/json`. Anything else is not the API server, so it gets an HTTP error early.
- **`MaxBytesReader`.** An update carries two objects. controller-runtime uses the same limit of 7 MiB and explains it: two objects of at most 3 MB, plus the rest of the request. Without a limit, one caller can fill your memory.
- **The version check.** The configuration says `admissionReviewVersions: ["v1"]`, so nothing else should arrive. If it does, the answer is an error and not a guess.
- **A handler error becomes HTTP 500.** For the API server this is a failed *call*, and `failurePolicy` applies. The text after "image guard:" reaches the user, so it must be useful and must not leak internals.
- **`uid`.** The API server refuses an answer with a different `uid`. It protects against mixed-up answers.
- **`TypeMeta: in.TypeMeta`.** The answer must have the same `apiVersion` and `kind` as the question.
- **`budget`.** The API server adds its deadline to the URL as `?timeout=2s`, rounded up to a full second (derived from the two dispatchers). The handler stops at 80% of it. It then has time to say *why* it failed, and the difference is visible in the measurements below.

### The validating handler

```go
// Validate refuses Pods with images that break the rule.
func Validate(_ context.Context, req *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error) {
	var pod corev1.Pod
	if err := decode(req.Object.Raw, &pod); err != nil {
		return nil, err
	}
	var old *corev1.Pod
	if len(req.OldObject.Raw) > 0 {
		old = &corev1.Pod{}
		if err := decode(req.OldObject.Raw, old); err != nil {
			return nil, err
		}
	}

	problems := images.CheckPod(&pod, old)
	resp := &admissionv1.AdmissionResponse{
		Allowed:          len(problems) == 0,
		AuditAnnotations: map[string]string{"problems": strconv.Itoa(len(problems))},
	}
	if !resp.Allowed {
		resp.Result = &metav1.Status{
			Code:    http.StatusForbidden,
			Reason:  metav1.StatusReasonForbidden,
			Message: strings.Join(problems, "; "),
		}
	}
	return resp, nil
}
```

- `oldObject` is `null` on a create. The Go type `RawExtension` leaves `Raw` empty in that case.
- The `code` and `reason` are set to 403 and `Forbidden`. Without a code the client gets 400, which looks like a malformed request.
- All problems are reported at once. A user who fixes one image per attempt will not like your webhook.
- `auditAnnotations` go into the audit log with the webhook's name as prefix, also for allowed requests. Use them for facts that you want to count later.

> [!warning] Always read the operation
> `object` is `null` for a `DELETE`. This handler is only registered for `CREATE` and `UPDATE`. If somebody adds `DELETE` to the rules, `decode` fails on the empty input, the answer is an HTTP 500, and with `Fail` no Pod can be deleted any more. A handler that may see several operations should switch on `req.Operation`.

### The mutating handler

```go
// operation is one step of a JSON Patch (RFC 6902).
type operation struct {
	Op    string `json:"op"`
	Path  string `json:"path"`
	Value any    `json:"value"`
}

// pointer escapes one key for use in a JSON Pointer (RFC 6901).
var pointer = strings.NewReplacer("~", "~0", "/", "~1")

// OriginalPrefix starts the annotation that keeps the image the user asked for.
const OriginalPrefix = "original-image.example.com/"

// Mutator sends Docker Hub images to the mirror.
type Mutator struct {
	// Prefetch asks the mirror to fetch an image early. It is a side effect.
	Prefetch func(image string)
}

// Mutate answers with a JSON Patch.
func (m *Mutator) Mutate(_ context.Context, req *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error) {
	var pod corev1.Pod
	if err := decode(req.Object.Raw, &pod); err != nil {
		return nil, err
	}

	resp := &admissionv1.AdmissionResponse{Allowed: true}
	var patch []operation
	if pod.Annotations == nil {
		patch = append(patch, operation{"add", "/metadata/annotations", map[string]string{}})
	}
	rewritten := 0
	for _, ref := range images.Refs(&pod.Spec) {
		image, changed := images.Mirror(ref.Image)
		if !changed {
			continue
		}
		rewritten++
		patch = append(patch,
			operation{"replace", ref.Path, image},
			operation{"add", "/metadata/annotations/" + pointer.Replace(OriginalPrefix+ref.Name), ref.Image})
		resp.Warnings = append(resp.Warnings, fmt.Sprintf("container %q: image %s is pulled from %s", ref.Name, ref.Image, image))
		if m.Prefetch != nil && (req.DryRun == nil || !*req.DryRun) {
			m.Prefetch(image)
		}
	}
	if rewritten == 0 {
		return resp, nil
	}

	raw, err := json.Marshal(patch)
	if err != nil {
		return nil, err
	}
	patchType := admissionv1.PatchTypeJSONPatch
	resp.Patch, resp.PatchType = raw, &patchType
	resp.AuditAnnotations = map[string]string{"rewritten": strconv.Itoa(rewritten)}
	return resp, nil
}
```

- **`Value` has no `omitempty`.** With it, an operation that sets `""`, `false` or `0` would lose its value and become invalid.
- **`strings.NewReplacer` works in one pass.** Two calls of `ReplaceAll` in the wrong order escape the result of the first one again. The trap table below shows what then happens.
- **The annotations map is created only if it is missing.** An `add` to an existing map would replace it whole.
- **One annotation per container.** If the webhook runs a second time, because another webhook has added a container, the new record does not overwrite the first one.
- **The patch changes single fields.** It never sends the whole Pod back. The section about unknown fields shows why.
- **The warning** tells the user about the change at once. Otherwise they find out when a GitOps tool reports a difference. The documentation asks for at most 120 characters if possible, and no "Warning:" prefix.
- **`Prefetch` is a side effect.** It asks the mirror to fetch the image early. The Pod may still be refused later, and then an image was fetched for nothing. That is harmless, so no controller needs to repair it. It must not happen in a dry run, and the configuration has to say `sideEffects: NoneOnDryRun`.

### The server

```go
// KeyPair serves the certificate that is on disk now, not the one from the start.
type KeyPair struct {
	CertFile, KeyFile string

	mu      sync.Mutex
	current *tls.Certificate
	modTime time.Time
}

// Get runs on every TLS handshake.
func (k *KeyPair) Get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	k.mu.Lock()
	defer k.mu.Unlock()

	info, err := os.Stat(k.CertFile)
	if err == nil && (k.current == nil || !info.ModTime().Equal(k.modTime)) {
		var pair tls.Certificate
		if pair, err = tls.LoadX509KeyPair(k.CertFile, k.KeyFile); err == nil {
			k.current, k.modTime = &pair, info.ModTime()
			slog.Info("certificate loaded", "notAfter", pair.Leaf.NotAfter)
		}
	}
	if k.current == nil {
		return nil, err
	}
	if err != nil {
		slog.Error("keeping the old certificate", "err", err)
	}
	return k.current, nil
}

// Server is the webhook server with its health endpoint.
type Server struct {
	Webhooks http.Handler
	Keys     *KeyPair
	// Drain is the time between "not ready" and the end of the listener.
	Drain time.Duration

	stopping atomic.Bool
}

// Run serves until ctx ends, and then stops without dropping a call.
func (s *Server) Run(ctx context.Context, webhooks, health net.Listener) error {
	if _, err := s.Keys.Get(nil); err != nil {
		return err
	}
	http1 := new(http.Protocols)
	http1.SetHTTP1(true)
	main := &http.Server{
		Handler:           http.HandlerFunc(s.serve),
		Protocols:         http1,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: s.Keys.Get},
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      35 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	probes := &http.Server{Handler: http.HandlerFunc(s.ready), ReadHeaderTimeout: 5 * time.Second}

	failed := make(chan error, 2)
	go func() { failed <- main.ServeTLS(webhooks, "", "") }()
	go func() { failed <- probes.Serve(health) }()

	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}

	s.stopping.Store(true)
	time.Sleep(s.Drain)
	stop, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return errors.Join(main.Shutdown(stop), probes.Shutdown(stop))
}

// serve asks callers to connect again while the server is stopping.
func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	if s.stopping.Load() {
		w.Header().Set("Connection", "close")
	}
	s.Webhooks.ServeHTTP(w, r)
}
```

- **`KeyPair.Get` runs on every TLS handshake** and looks at the file's modification time. A renewed certificate is used by the next connection, without a restart. If the new pair cannot be read, for example because only one of two files has been written yet, the old one stays in use and the next handshake tries again.
- **HTTP/1.1 only.** For every webhook that is not on a loopback address, the API server itself offers only HTTP/1.1. The source gives the reason: an HTTP/2 client keeps one connection and does not spread requests over several backends (`staging/src/k8s.io/apiserver/pkg/util/webhook/client.go`). Switching HTTP/2 off loses nothing, and tests on 127.0.0.1 then behave like the cluster.
- **Timeouts** keep a slow client from holding a connection. `WriteTimeout` is above the largest possible webhook timeout of 30 seconds. `IdleTimeout` is above the 90 seconds after which the API server's own transport closes an idle connection, so that normally the client closes first.
- **Health is a second port without TLS.** If the webhook port later demands a client certificate, the kubelet could not pass it.
- **`Drain` and `Connection: close`** are for the end of a replica's life. The section on replacing replicas measures what they are worth.

### A captured exchange

This is what the API server sent for a Pod with the image `nginx:1.29`. The test recorded it. Removed here: `managedFields`, `status`, `userInfo.extra` and the defaulted Pod fields other than `imagePullPolicy`.

```json
{
  "kind": "AdmissionReview",
  "apiVersion": "admission.k8s.io/v1",
  "request": {
    "uid": "73b75747-7aa0-49d6-9800-872595df0c88",
    "kind": {
      "group": "",
      "version": "v1",
      "kind": "Pod"
    },
    "resource": {
      "group": "",
      "version": "v1",
      "resource": "pods"
    },
    "requestKind": {
      "group": "",
      "version": "v1",
      "kind": "Pod"
    },
    "requestResource": {
      "group": "",
      "version": "v1",
      "resource": "pods"
    },
    "name": "mutated",
    "namespace": "shop-raw",
    "operation": "CREATE",
    "userInfo": {
      "username": "admin",
      "groups": [
        "system:masters",
        "system:authenticated"
      ]
    },
    "object": {
      "kind": "Pod",
      "apiVersion": "v1",
      "metadata": {
        "name": "mutated",
        "namespace": "shop-raw"
      },
      "spec": {
        "containers": [
          {
            "name": "web",
            "image": "nginx:1.29",
            "imagePullPolicy": "IfNotPresent"
          }
        ]
      }
    },
    "oldObject": null,
    "dryRun": false,
    "options": {
      "kind": "CreateOptions",
      "apiVersion": "meta.k8s.io/v1"
    }
  }
}
```

The path was `/mutate?timeout=1s`. Note `imagePullPolicy`: the client did not send it. Defaults are filled in *before* admission.

The answer, complete:

```json
{
  "kind": "AdmissionReview",
  "apiVersion": "admission.k8s.io/v1",
  "response": {
    "uid": "73b75747-7aa0-49d6-9800-872595df0c88",
    "allowed": true,
    "patch": "W3sib3AiOiJhZGQiLCJwYXRoIjoiL21ldGFkYXRhL2Fubm90YXRpb25zIiwidmFsdWUiOnt9fSx7Im9wIjoicmVwbGFjZSIsInBhdGgiOiIvc3BlYy9jb250YWluZXJzLzAvaW1hZ2UiLCJ2YWx1ZSI6InJlZ2lzdHJ5LmV4YW1wbGUuY29tL21pcnJvci9kb2NrZXIuaW8vbGlicmFyeS9uZ2lueDoxLjI5In0seyJvcCI6ImFkZCIsInBhdGgiOiIvbWV0YWRhdGEvYW5ub3RhdGlvbnMvb3JpZ2luYWwtaW1hZ2UuZXhhbXBsZS5jb21+MXdlYiIsInZhbHVlIjoibmdpbng6MS4yOSJ9XQ==",
    "patchType": "JSONPatch",
    "auditAnnotations": {
      "rewritten": "1"
    },
    "warnings": [
      "container \"web\": image nginx:1.29 is pulled from registry.example.com/mirror/docker.io/library/nginx:1.29"
    ]
  }
}
```

The decoded patch:

```json
[{"op":"add","path":"/metadata/annotations","value":{}},{"op":"replace","path":"/spec/containers/0/image","value":"registry.example.com/mirror/docker.io/library/nginx:1.29"},{"op":"add","path":"/metadata/annotations/original-image.example.com~1web","value":"nginx:1.29"}]
```

And the answer of the validating webhook to another Pod with two bad images:

```json
{
  "kind": "AdmissionReview",
  "apiVersion": "admission.k8s.io/v1",
  "response": {
    "uid": "9c88fc8d-b533-45d7-9e72-dd1d7ff612c5",
    "allowed": false,
    "status": {
      "metadata": {},
      "message": "container \"web\": image \"quay.io/example/web:1\" is not from registry.example.com/; container \"web-1\": image \"registry.example.com/web\" needs a fixed tag or a digest",
      "reason": "Forbidden",
      "code": 403
    },
    "auditAnnotations": {
      "problems": "2"
    }
  }
}
```

The client sees HTTP 403 and:

```text
admission webhook "guard.images.example.com" denied the request: container "web": image "quay.io/example/web:1" is not from registry.example.com/; container "web-1": image "registry.example.com/web" needs a fixed tag or a digest
```

The audit log of the first request contained these annotations, among others:

```json
{
  "guard.images.example.com/problems": "0",
  "mirror.images.example.com/rewritten": "1",
  "mutation.webhook.admission.k8s.io/round_0_index_1": "{\"configuration\":\"raw-image-mirror.example.com\",\"webhook\":\"mirror.images.example.com\",\"mutated\":true}"
}
```

`raw-` is a prefix that the test adds to the configuration name, because both versions of the webhook run against the same API server.

## Version 2: controller-runtime

The library takes over the envelope, the decoding, the patch, the certificate reload and basic metrics. What is left is the rule:

```go
// PodMirror sends Docker Hub images to the mirror.
type PodMirror struct {
	Prefetch func(image string)
}

// Default changes the Pod in place. The library works out the patch.
func (m *PodMirror) Default(ctx context.Context, pod *corev1.Pod) error {
	req, err := admission.RequestFromContext(ctx)
	if err != nil {
		return err
	}
	dryRun := req.DryRun != nil && *req.DryRun

	for _, containers := range [][]corev1.Container{pod.Spec.InitContainers, pod.Spec.Containers} {
		for i := range containers {
			c := &containers[i]
			image, changed := images.Mirror(c.Image)
			if !changed {
				continue
			}
			if pod.Annotations == nil {
				pod.Annotations = map[string]string{}
			}
			pod.Annotations[originalPrefix+c.Name] = c.Image
			c.Image = image
			if m.Prefetch != nil && !dryRun {
				m.Prefetch(image)
			}
		}
	}
	return nil
}

// PodGuard refuses Pods with images that break the rule.
type PodGuard struct{}

func (PodGuard) ValidateCreate(_ context.Context, pod *corev1.Pod) (admission.Warnings, error) {
	return nil, refuse(images.CheckPod(pod, nil))
}

func (PodGuard) ValidateUpdate(_ context.Context, old, pod *corev1.Pod) (admission.Warnings, error) {
	return nil, refuse(images.CheckPod(pod, old))
}

func (PodGuard) ValidateDelete(context.Context, *corev1.Pod) (admission.Warnings, error) {
	return nil, nil
}

func refuse(problems []string) error {
	if len(problems) == 0 {
		return nil
	}
	return errors.New(strings.Join(problems, "; "))
}

// Setup registers both webhooks at the manager's webhook server.
func Setup(mgr ctrl.Manager, mirror *PodMirror) error {
	return ctrl.NewWebhookManagedBy(mgr, &corev1.Pod{}).
		WithDefaulter(mirror).
		WithDefaulterCustomPath("/mutate").
		WithValidator(PodGuard{}).
		WithValidatorCustomPath("/validate").
		Complete()
}
```

- **`Default` changes the object in place.** The library compares the result with the bytes it received and builds the patch from the difference. Missing maps and escaping are not your problem any more.
- **The request is in the context.** `dryRun`, the user and the namespace are only available through `admission.RequestFromContext`.
- **Custom paths** make both versions interchangeable behind the same configuration. The default would be `/mutate--v1-pod` and `/validate--v1-pod`.
- **The typed interfaces are narrower than the protocol.** A `Validator` returns warnings but no audit annotations. A `Defaulter` returns only an error, so this version cannot warn the user about the changed image. There is no method for `CONNECT`. If you need any of these, implement `admission.Handler`, whose response type has all fields.

### What the library decides for you

| Situation | Version 1 | controller-runtime v0.25.3 |
|---|---|---|
| The object cannot be decoded | HTTP 500, `failurePolicy` decides | `allowed: false` with code 400: **a refusal** |
| Your function returns an error | You choose: refusal or failed call | A refusal, 403 or the code of an API status error |
| Panic in the handler | The connection breaks, `failurePolicy` decides | `allowed: false` with code 500: **a refusal** |
| `DELETE` arrives at a mutating webhook | Your code | Allowed, `Default` is not called |
| Certificate files change | Next handshake | File watch, plus a check every 10 seconds |
| SIGTERM | Drains, then stops | No drain. When its turn comes in the manager's stop order, the server stops listening and waits for running calls. Their context is already cancelled |

The library rows are derived from `pkg/webhook/admission/`, `pkg/webhook/server.go`, `pkg/certwatcher/certwatcher.go` and `pkg/internal/httpserver/server.go`. The panic row was also tested.

> [!warning] With controller-runtime, `Ignore` does not cover a bug in your handler
> A panic is recovered and sent as a refusal. In the test, a webhook with `failurePolicy: Ignore` and a write to a nil map refused every Pod: `admission webhook "panic-ctrl-ignore.example.com" denied the request: panic: assignment to entry in nil map [recovered]`. The same holds for an error that you return because a backend did not answer. The typed interfaces have no way to say "I do not know". If you need `Ignore` to work for such cases, set `RecoverPanic(false)` and accept that a panic then ends the call, or decide in the handler to allow the request with a warning.

### Fields that your Go types do not know

A cluster is upgraded before your webhook is. The API server may then send fields that your version of `k8s.io/api` does not have. Decoding drops them. If you encode the typed Pod again and compare it with the original, the difference contains a `remove` for each of them.

A unit test shows this with an invented field `futureField` in a Pod's `spec`:

```go
// Marshalling the whole typed object drops what the Go type does not know.
func TestNaiveDiffLosesUnknownFields(t *testing.T) {
	req := request()
	var pod corev1.Pod
	if err := json.Unmarshal(req.Object.Raw, &pod); err != nil {
		t.Fatal(err)
	}
	pod.Spec.Containers[0].Image = "registry.example.com/web:1"
	changed, err := json.Marshal(&pod)
	if err != nil {
		t.Fatal(err)
	}
	if len(removes(t, admission.PatchResponseFromRaw(req.Object.Raw, changed))) != 1 {
		t.Error("expected the unknown field to be removed")
	}
}

func TestDefaulterKeepsUnknownFields(t *testing.T) {
	resp := admission.WithDefaulter[*corev1.Pod](scheme.Scheme, &PodMirror{}).Handle(context.Background(), request())
	if !resp.Allowed || len(resp.Patches) == 0 || len(removes(t, resp)) != 0 {
		t.Errorf("%+v", resp)
	}
}
```

```text
=== RUN   TestNaiveDiffLosesUnknownFields
    patch_test.go:30: removes [/spec/futureField]
=== RUN   TestDefaulterKeepsUnknownFields
    patch_test.go:30: removes []
```

`WithDefaulter` works out which removals come only from its own Go types and drops them. The helper `admission.PatchResponseFromRaw` does not. Version 1 is safe for a different reason: it names each path that it changes.

## Registering the webhook

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingWebhookConfiguration
metadata:
  name: image-mirror.example.com
webhooks:
  - name: mirror.images.example.com
    clientConfig:
      service: {namespace: image-guard, name: image-guard, path: /mutate}
      caBundle: Q0EtQlVORExF # placeholder: base64 of the PEM bundle
    rules:
      - operations: ["CREATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods"]
        scope: Namespaced
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "image-guard"]
    matchConditions:
      - name: has-foreign-image
        expression: >-
          (object.spec.containers + object.spec.?initContainers.orValue([]))
          .exists(c, !c.image.startsWith('registry.example.com/'))
    admissionReviewVersions: ["v1"]
    sideEffects: NoneOnDryRun
    failurePolicy: Ignore
    timeoutSeconds: 1
    reinvocationPolicy: IfNeeded
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: image-guard.example.com
webhooks:
  - name: guard.images.example.com
    clientConfig:
      service: {namespace: image-guard, name: image-guard, path: /validate}
      caBundle: Q0EtQlVORExF # placeholder: base64 of the PEM bundle
    rules:
      - operations: ["CREATE", "UPDATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods", "pods/ephemeralcontainers", "pods/dynamic"]
        scope: Namespaced
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "image-guard"]
    matchConditions:
      - name: brings-in-an-image
        expression: >-
          oldObject == null ||
          object.spec.containers.map(c, c.image) != oldObject.spec.containers.map(c, c.image) ||
          object.spec.?initContainers.orValue([]).map(c, c.image) !=
          oldObject.spec.?initContainers.orValue([]).map(c, c.image) ||
          object.spec.?ephemeralContainers.orValue([]).map(c, c.image) !=
          oldObject.spec.?ephemeralContainers.orValue([]).map(c, c.image) ||
          object.spec.?volumes.orValue([]).filter(v, has(v.image)).map(v, v.image.reference) !=
          oldObject.spec.?volumes.orValue([]).filter(v, has(v.image)).map(v, v.image.reference)
    admissionReviewVersions: ["v1"]
    sideEffects: None
    failurePolicy: Fail
    timeoutSeconds: 2
```

The reason for each choice:

| Field | Choice | Why |
|---|---|---|
| `rules`, mutating | Only `CREATE` on `pods` | On an update it would change the image of a running Pod, and the kubelet would restart that container |
| `rules`, validating | `CREATE` and `UPDATE`, with `pods/ephemeralcontainers` and `pods/dynamic` | A Pod's image can be changed later, and `kubectl debug` adds images through the subresource. `pods/dynamic` adds containers to a running Pod (gate `DynamicContainers`, alpha in v1.38, off). Its documentation asks for this rule. The tests do not cover it, because the gate is off |
| `namespaceSelector` | Excludes `kube-system` and the webhook's own namespace, by the immutable name label | The cluster's own Pods and the webhook must start without the webhook |
| `matchConditions`, mutating | Skip Pods that need no change | Fewer calls. An outage does not touch Pods that already use the company registry |
| `matchConditions`, validating | Skip updates that change no image | See below |
| `sideEffects` | `NoneOnDryRun` and `None` | The mutating one prefetches |
| `failurePolicy` | `Ignore`, then `Fail` | Convenience fails open, the check fails closed |
| `timeoutSeconds` | 1 and 2 | The work takes about a millisecond. The default of 10 seconds only makes an outage slower |
| `reinvocationPolicy` | `IfNeeded` | Another webhook may add a sidecar with a Docker Hub image. This works only for Pods that passed `has-foreign-image` the first time, see "Running twice" |
| `matchPolicy` | Left out: `Equivalent` | See the example with two API versions |

**The condition on updates is worth its length.** Controllers update Pods all the time without touching images. The Job controller, for example, patches each finished Pod to remove its tracking finalizer. Without the condition, an outage of this webhook would stop Jobs from completing, although no new image is involved. The test with a dead server confirms the intended result: a label change passes, a new image and a new Pod do not.

> [!warning] A condition is part of the rule
> A match condition decides whether the check happens at all, so a mistake in it is a hole. Two principles keep it safe. Compare with *all* places that the handler checks (here three container lists and the image volumes). And prefer conditions that are obviously too wide over clever ones. For the mutating webhook this is less critical, because the validating one sees the result.

### When `matchPolicy` matters

The test registered a webhook for `horizontalpodautoscalers` in `autoscaling/v2` only, and then created an autoscaler through the older `autoscaling/v1`:

| `matchPolicy` | Called? | What the webhook received |
|---|---|---|
| `Exact` | No | Nothing. The rule was bypassed by using another version |
| `Equivalent` | Yes | The object converted to `v2`, with `kind.version: v2` and `requestKind.version: v1` |

So a handler that decodes `v2` needs no code for `v1`. Use `kind` to choose how to decode, and `requestKind` only for messages.

## Patch traps

A **JSON Patch** (RFC 6902) is a list of operations. Each names a place by a **JSON Pointer** (RFC 6901), a path in which `/` separates the steps. The operations run in order, each on the result of the one before.

Each row below is a test. A webhook with `failurePolicy: Ignore` returned the patch, and the table shows what came back from the API server. "Silent" means that the request succeeded with a wrong result.

### Missing parents

| Object | Patch | Result |
|---|---|---|
| No annotations | `add /metadata/annotations/checked` | **500**, see the message below |
| No annotations | `add /metadata/annotations` = `{}`, then `add /metadata/annotations/checked` | `{"checked":"yes"}` |
| Annotation `team: shop` | The same two operations | **Silent:** `{"checked":"yes"}`. The user's annotation is gone |

```text
Internal error occurred: add operation does not apply: doc is missing path: "/metadata/annotations/checked": missing value
```

`Ignore` does not help, because the call itself worked. The third row is the usual "fix" of the first one. `add` on an existing member replaces it. So look first, and create the map only if it is missing.

### Escaping

In a JSON Pointer, `~` is written `~0` and `/` is written `~1`.

| Intended key | Path written | Result |
|---|---|---|
| Annotation `example.com/checked` | `/metadata/annotations/example.com/checked` | **500**: `doc is missing path` |
| Annotation `example.com/checked` | `/metadata/annotations/example.com~1checked` | Correct |
| Annotation `example.com/checked` | `/metadata/annotations/example.com~01checked` (escaped twice) | **422**, the key became `example.com~1checked` |
| CSI volume attribute `a~1b` | `.../volumeAttributes/a~1b` | **Silent:** the key became `a/b` |
| CSI volume attribute `a~1b` | `.../volumeAttributes/a~01b` | Correct |

Keys of labels and annotations cannot contain `~` at all, so there the mistake is caught by validation. It stays silent in maps with free keys, such as `volumeAttributes` or the fields of a custom resource. The 422 row is what two `ReplaceAll` calls in the wrong order produce.

### List positions

The Pod has the containers `web`, `web-1` and `web-2`, or only `web`.

| Goal | Patch | Result |
|---|---|---|
| Remove the first two | `remove .../0`, then `remove .../1` | **Silent:** `web-1` is left. The wrong container was removed |
| Remove the first two | `remove .../1`, then `remove .../0` | `web-2` is left, as intended |
| Insert `proxy` first and change the image of `web` | `add /spec/containers/0`, then `replace /spec/containers/0/image` | **Silent:** the image of `proxy` was changed |
| Add `proxy` and change the image of `web` | `add /spec/containers/-`, then `replace /spec/containers/0/image` | Correct |
| Change a container that does not exist | `replace /spec/containers/1/image` | **500**: `doc is missing path` |

Each operation shifts the positions for the next one. Remove from the end, append with `-`, and do replacements before insertions. You do not have to fear another webhook *between* your answer and its application: the patch is applied to the same object that was sent to you.

### Defaults

| Goal | Patch | Result |
|---|---|---|
| Unset `imagePullPolicy` | `remove .../imagePullPolicy` | `IfNotPresent`: the default came back |
| Force `Always` | `replace .../imagePullPolicy` = `Always` | `Always` |
| Change the untagged image `registry.example.com/web` to `web:1.4.2` | `replace .../image` | **Silent:** the policy stays `Always` |
| The same, with a fresh default | `replace .../image`, then `remove .../imagePullPolicy` | `IfNotPresent` |
| Set a misspelled field `imagePulPolicy` | `add .../imagePulPolicy` | **Silent:** nothing changed |

Three facts explain the table. Defaults are set before you see the object, so "the user did not set this" is not visible to you. A test like "add it if it is absent" never fires for a defaulted field. The API server sets defaults again after each patch, so removing a defaulted field means "choose again". And a default that was *derived* from another field, like the pull policy from the tag, is not derived again when you change that field.

### Running twice

The first webhook has `reinvocationPolicy: IfNeeded` and injects something. A second webhook changes an annotation, so the first one runs again. It was called twice in all three tests:

| The first webhook | Result |
|---|---|
| Appends a container `proxy` without looking | **422**: `Pod "web" is invalid: spec.containers[2].name: Duplicate value: "proxy"` |
| Appends an environment variable without looking | **Silent:** the variable is stored twice |
| Appends `proxy` only if no container has that name | One `proxy`, as intended |

**The second call is never a first call.** A webhook that was skipped in the first round, for example by a match condition, is not called in the second one either. This affects the mirror configuration above. In the test, a second webhook added a sidecar from Docker Hub behind it:

| Mirror configuration | The user's own image | Image of the injected sidecar |
|---|---|---|
| As published, with `has-foreign-image` | `registry.example.com/web:1` | **Unchanged:** `envoyproxy/envoy:v1`. The guard would refuse this Pod |
| Without the match condition | `registry.example.com/web:1` | `registry.example.com/mirror/docker.io/envoyproxy/envoy:v1` |

So if an injector in your cluster uses Docker Hub images, remove the match condition and accept one call for each new Pod, or give the injector an image from the company registry.

Note who pays for the first row of the table before. The webhook worked for months, then another team installed theirs, and now no Pod can be created. Write a test that applies your handler to its own output, and expect an empty patch.

## When the webhook fails

Each row is one test with a validating webhook and `timeoutSeconds: 1`. The error is what the client received with `failurePolicy: Fail`, always as HTTP 500, after the fixed beginning:

```text
Internal error occurred: failed calling webhook "<name>": 
```

The port in the messages is replaced by 9443. Times come from one run with many tests in parallel.

| What is wrong | Rest of the message | Time with `Fail` | Time with `Ignore` |
|---|---|---|---|
| Nobody listens | `failed to call webhook: Post "https://127.0.0.1:9443/?timeout=1s": dial tcp 127.0.0.1:9443: connect: connection refused` | 3 ms | 4 ms |
| The server never answers | `failed to call webhook: Post "https://127.0.0.1:9443/?timeout=1s": context deadline exceeded` | 1,097 ms | 1,005 ms |
| The handler gives up at 80% of the time | `failed to call webhook: an error on the server ("image guard: the image catalogue did not answer in time") has prevented the request from succeeding` | 899 ms | 900 ms |
| The server answers HTTP 500 | `failed to call webhook: an error on the server ("no idea") has prevented the request from succeeding` | 96 ms | 7 ms |
| The handler panics (`net/http`) | `failed to call webhook: Post "https://127.0.0.1:9443/?timeout=1s": EOF` | 5 ms | 5 ms |
| Wrong `uid` in the answer | `received invalid webhook response: expected response.uid="...", got "1"` | 6 ms | 5 ms |
| Unknown certificate authority | `... tls: failed to verify certificate: x509: certificate signed by unknown authority` | 4 ms | 6 ms |
| Certificate without the right name | `... x509: cannot validate certificate for 127.0.0.1 because it doesn't contain any IP SANs` | 96 ms | 96 ms |
| Certificate expired | `... x509: certificate has expired or is not yet valid: current time ... is after ...` | 97 ms | 95 ms |
| The Service does not exist | `failed to call webhook: Post "https://image-guard.image-guard.svc:443/?timeout=1s": service "image-guard" not found` | not measured | not tested |

What to read from it:

- **A dead process is cheap, a hanging one is expensive.** A refused connection costs milliseconds. A hang costs the whole timeout for every write. A dropped packet, for example by a NetworkPolicy, behaves like a hang.
- The values around 95 ms are probably an effect of the parallel tests and not of the failure. In other runs, an HTTP 500 and an expired certificate also took 5 to 7 ms. Only the wrong name took more than 90 ms in every run.
- **With `Ignore`, the only trace is in the API server.** The Pods were created without any message to the client. The audit event had the annotation `failed-open.validating.webhook.admission.k8s.io/round_0_index_0` with the webhook's name.
- **The third row is the best failure.** The user learns which system is slow, and the API server gets its answer in time.

The two handlers behind rows two and three:

```go
// silent never answers, and ignores that the caller has gone.
var silent = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(3 * time.Second) })

// patient waits for something slow, but watches the context.
var patient = raw.Review(func(ctx context.Context, _ *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error) {
	select {
	case <-time.After(3 * time.Second):
		return allow(nil), nil
	case <-ctx.Done():
		return nil, errors.New("the image catalogue did not answer in time")
	}
})
```

> [!danger] `Ignore` with long timeouts still blocks writes
> Four mutating webhooks with `Ignore` and `timeoutSeconds: 10` hung in one test. The Pod was **not** created. After 34.0 seconds the client got HTTP 504: `Timeout: request did not complete within requested timeout - context deadline exceeded`. Mutating webhooks run one after another, and the whole request has 34 seconds.

A match condition that cannot be evaluated is a failure too, but the webhook is never called. With `Fail`:

```text
pods "web" is forbidden: expression 'object.metadata.annotations['example.com/tier'] != 'batch'' resulted in error: no such key: annotations
```

## Availability arithmetic

> [!info] How these numbers are built
> The formulas are my own derivation from the dispatch rules. The availability figures are assumptions for the calculation, not measurements.

### The write path as a chain

A write with `Fail` webhooks succeeds only if the API server and every matching webhook answer. If failures are independent:

`write availability = API server × webhook 1 × webhook 2 × ...`

| Matching webhooks with `Fail`, each 99.9% available | Chain | Lost per 30 days (43,200 minutes) |
|---|---|---|
| 1 | 99.90% | 43 minutes |
| 3 | 99.70% | 130 minutes |
| 5 | 99.50% | 216 minutes |

A webhook with `Ignore` leaves this chain, as long as its timeout is short. It enters another one: the availability of your *rule*. A check that is skipped for 43 minutes each month is not a security control.

### Replicas help less than the formula says

Three replicas that are each up 99% of the time give 1 - 0.01³ = 99.9999% on paper. Three things spoil it:

- **Shared causes.** All replicas use the same certificate, the same `caBundle`, the same image and the same configuration. The errors in the table above that come from certificates hit all of them at once.
- **Detection time.** After a node loses power, it takes 40 to 60 seconds until its Pods count as not ready ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). Until then the Service still sends connections to the dead replica. With three replicas, about a third of new connections go nowhere, and each costs the full timeout.
- **Who retries?** Controllers try again, a person or a pipeline does not. With a failure chance of 1/3 per try, three independent tries all fail with (1/3)³ = 3.7%.

So the timeout, not only the number of replicas, decides how a node failure feels.

### The latency budget

For this chapter's configuration, the worst case for one Pod create is:

| Step | Seconds |
|---|---|
| Mutating call | 1 |
| Second mutating call, if another webhook changes the Pod | 1 |
| Validating call | 2 |
| **Sum** | **4 of the 34** |

If the handler asks another system, set that call's timeout *below* the budget, and prefer a cache that a background loop fills. A webhook that waits for a registry has the registry's availability, not its own.

The normal cost was measured with 500 dry-run creates in sequence, three rounds:

| Check on the Pod | Median | 99th percentile |
|---|---|---|
| None | 0.91 to 1.21 ms | 1.3 to 3.5 ms |
| CEL policy | 1.01 to 1.19 ms | 1.6 to 2.0 ms |
| Webhook, version 1 | 1.21 to 1.76 ms | 1.8 to 2.5 ms |

The webhook added a few tenths of a millisecond, on the *same machine* and over an open connection. In a cluster, add the network round trip, and a TLS handshake for each new connection. The differences between policy and "none" are within the noise. Do not read more into this table.

## A webhook that blocks its own repair

### Its own namespace

The test installs a `Fail` webhook that matches its own namespace, with no server running. Then it plays the ReplicaSet controller and creates the replacement Pod `image-guard-0`:

```text
500 Internal error occurred: failed calling webhook "own.example.com": failed to call webhook: Post "https://127.0.0.1:9443/?timeout=1s": dial tcp 127.0.0.1:9443: connect: connection refused
```

Waiting does not help, and the test checks this too. After the namespace was excluded in the `namespaceSelector`, the same create succeeded.

### Its own configuration

Here the API server protects you. The test registered a webhook for *all* resources in `admissionregistration.k8s.io` and in `scheduling.k8s.io`. It was called for a PriorityClass. It was not called when its own configuration was updated and deleted. So the repair by deleting the configuration works even if the rules say otherwise. This holds for webhooks registered through the API. [[13 - Break-Glass and Emergency Access]] has the full recovery procedure for admission that refuses everything, and the exception for configurations loaded from files.

### Its own certificate

This deadlock is easy to miss, because the webhook is running. It guards Secrets with `Fail`, and its certificate has expired. The new certificate is delivered as an update of a Secret:

```text
500 Internal error occurred: failed calling webhook "secrets.example.com": failed to call webhook: Post "https://127.0.0.1:9443/?timeout=1s": tls: failed to verify certificate: x509: certificate has expired or is not yet valid: current time ... is after ...
```

The certificate controller cannot store the renewal, because the old certificate is no longer valid. Excluding the webhook's own namespace solves it, if the Secret lives there.

### The list to check

Ask for each object: does the webhook need it in order to start or stay up, and does the webhook match it?

- Its Pods, ReplicaSet and Deployment, its Secrets, ConfigMaps and ServiceAccount.
- The Pods of the CNI plugin, `kube-proxy`, CoreDNS and the certificate controller.
- Leases: of the nodes, of the scheduler and controller manager, and of the webhook's own leader election.
- Its image. This chapter's guard must be able to pull `registry.example.com/image-guard`, and that registry may run in the same cluster.
- Another webhook that matches the first one's namespace.

> [!warning] The exempt namespace is a gap
> Whoever may create Pods in `kube-system` or `image-guard` avoids the check. Limit who can write there with RBAC, and cover both namespaces with a control that needs no server, such as Pod Security levels ([[06 - Pod Security - Security Contexts and Pod Security Standards]]). In the manifest below the namespace itself enforces `restricted`. Static Pods are a gap as well: the kubelet starts them from a file, and refusing the mirror Pod only hides them from the API ([[01 - Pods]]).

## Certificates

The API server checks three things on each new connection: a trusted signer, a valid date, and the name. For a `service` the name is `<service>.<namespace>.svc`, here `image-guard.image-guard.svc`. It has to be in the subject alternative names; the common name does not count. [[31 - TLS 1.3, Certificates and DTLS]] explains the handshake.

### Where the certificate and `caBundle` come from

| Method | How `caBundle` is filled | Watch out for |
|---|---|---|
| **cert-manager** ([[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]) | cainjector copies the CA of a Certificate named in the annotation `cert-manager.io/inject-ca-from` | The webhook now depends on cert-manager. Do not match its Pods or Secrets |
| **The webhook does it itself** | It creates a CA, stores it in a Secret and patches its own configuration | It needs write access to webhook configurations, which is a powerful permission. Limit it with `resourceNames` |
| **Helm template functions** (`genCA`, `genSignedCert`) | Rendered into Secret and configuration in one go | A plain use makes a new CA at each upgrade. The Secret and the configuration change at different moments, and running Pods hold the old certificate |
| **By hand or from a company CA** | You write it | Nobody renews it. Put the expiry date into monitoring |

A GitOps tool that owns the configuration will see an injected `caBundle` as drift and may remove it. Leave the field out of the manifest and tell the tool to ignore it.

### Replacing the leaf: no outage

As long as the CA stays the same, a renewal is only a file change. In the test a client created a Pod every 20 ms or so while the certificate was replaced, and the server then asked its callers to reconnect:

```text
same CA | 79 writes | 0 failed | 13 connections
```

In a cluster there is a delay in front of this. The kubelet updates files from a Secret with a lag of up to its sync period plus the propagation of the change, and a volume mounted with `subPath` is never updated. So renew days before the expiry, not minutes.

### Replacing the CA: the failure comes later

This is the dangerous case. The server got a certificate from a new CA, and `caBundle` still held the old one:

```text
stale, connection still open | 88 writes | 0 failed
stale, new connection | 44 writes | 44 failed | ... tls: failed to verify certificate: x509: certificate signed by unknown authority
repaired 6ms after the update of caBundle
```

> [!danger] A broken CA rotation looks fine at first
> The API server verifies the certificate only when it opens a connection. An open connection continues to work. The error appears when the connection is replaced: at the next restart of a replica, after an idle period, or on another API server. That can be long after the change, and nobody connects the two events. After every rotation, force new connections by restarting one replica, and look at the error metric.

The safe order has three steps, and the test runs them under load:

```go
		setBundle(t, name, append(append([]byte{}, oldCA.PEM...), newCA.PEM...)) // 1. trust both
		time.Sleep(time.Second)
		h.CA = newCA
		h.issue(pki.Leaf{IPs: []string{"127.0.0.1"}}) // 2. serve the new one
		h.reconnect()
		time.Sleep(time.Second)
		setBundle(t, name, newCA.PEM) // 3. forget the old one
```

```text
overlap | 141 writes | 0 failed | 16 connections
```

1. **Trust both.** `caBundle` may contain several PEM certificates, one after the other. Wait until every API server has seen the change.
2. **Serve the new certificate**, and wait until all replicas do.
3. **Forget the old CA.**

`h.reconnect()` makes the server answer with `Connection: close` for 300 ms. The 16 connections prove that new handshakes took place in between. Many tools write only the current CA into `caBundle`. Check whether yours keeps the old one during a change. If not, use a CA that lives much longer than the leaves, and plan its replacement as a manual operation with both certificates in the bundle.

## Who is calling?

By default the webhook sees an anonymous TLS client. Anyone who can reach the port can send it an invented AdmissionReview. For the validating handler above, that gives away the rule and costs CPU time. For a webhook with side effects or with answers from an internal system, it is a real problem: the caller controls `userInfo`, `dryRun` and the object.

`userInfo` is only as trustworthy as the connection that brings it.

| Method | Needs | State |
|---|---|---|
| NetworkPolicy that allows only the API servers' addresses ([[10 - Network Policies]]) | A CNI plugin that enforces it, and known source addresses | Reduces who can connect, proves nothing |
| Client certificate or token in a kubeconfig file for the API server | Access to the API server's flags and files | Documented under "Authenticate API servers", tested below |
| Short-lived ServiceAccount tokens bound to the webhook configuration | Gate `APIServerWebhookAuthenticationToken`, alpha since v1.37, off | Covers only issuing the token. The API server does not present it by itself |

### With a client certificate

The API server needs `--admission-control-config-file` with this content, and the same block again for `MutatingAdmissionWebhook`:

```yaml
# not-validated: configuration files for kube-apiserver, not API objects
apiVersion: apiserver.config.k8s.io/v1
kind: AdmissionConfiguration
plugins:
  - name: ValidatingAdmissionWebhook
    configuration:
      apiVersion: apiserver.config.k8s.io/v1
      kind: WebhookAdmissionConfiguration
      kubeConfigFile: /etc/kubernetes/admission/webhooks.kubeconfig
---
apiVersion: v1
kind: Config
users:
  - name: image-guard.image-guard.svc # the webhook's DNS name, not a user name
    user:
      client-certificate: /etc/kubernetes/admission/client.crt
      client-key: /etc/kubernetes/admission/client.key
```

The `name` of the user entry selects the webhook. A port other than 443 is part of the name. The server demands the certificate:

```go
	tlsConfig := &tls.Config{
		GetCertificate: h.keys().Get,
		ClientAuth:     tls.RequireAndVerifyClientCert,
		ClientCAs:      pool,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if name := cs.PeerCertificates[0].Subject.CommonName; name != "kube-apiserver-webhooks" {
				return fmt.Errorf("caller %q is not the API server", name)
			}
			return nil
		},
	}
```

The test started an API server with such a file and called the webhook. That worked. Then it tried three other callers, and none reached the handler:

| Caller | Error at the caller |
|---|---|
| No certificate | `remote error: tls: certificate required` |
| Right name, signed by another CA | `remote error: tls: certificate required` (Go's client does not even send a certificate that the server's list of CAs does not cover) |
| Right CA, name `system:node:node-1` | `remote error: tls: bad certificate` |

The last row is why `VerifyConnection` checks the name. If you trust the cluster's general CA, every kubelet and every user with a client certificate has a valid one. Best use a separate CA only for this purpose, *and* check the name.

Practical limits: each API server needs the files, a managed control plane may not let you set them, and the client certificate also expires. With controller-runtime, `ClientCAName` turns the check on, and the CA file is read once at the start (derived from `pkg/webhook/server.go`). Add the name check through `TLSOpts`.

## Running it

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: image-guard
  labels:
    pod-security.kubernetes.io/enforce: restricted
---
apiVersion: v1
kind: Service
metadata:
  name: image-guard
  namespace: image-guard
spec:
  selector: {app: image-guard}
  ports:
    - port: 443
      targetPort: 9443
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: image-guard
  namespace: image-guard
spec:
  minAvailable: 1
  selector:
    matchLabels: {app: image-guard}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: image-guard
  namespace: image-guard
spec:
  replicas: 3
  strategy:
    rollingUpdate: {maxUnavailable: 0, maxSurge: 1}
  selector:
    matchLabels: {app: image-guard}
  template:
    metadata:
      labels: {app: image-guard}
    spec:
      automountServiceAccountToken: false
      priorityClassName: system-cluster-critical
      terminationGracePeriodSeconds: 45
      topologySpreadConstraints:
        - topologyKey: kubernetes.io/hostname
          maxSkew: 1
          whenUnsatisfiable: DoNotSchedule
          nodeTaintsPolicy: Honor
          labelSelector:
            matchLabels: {app: image-guard}
      securityContext:
        runAsNonRoot: true
        runAsUser: 65532
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: server
          image: registry.example.com/image-guard:1.0.0
          ports:
            - containerPort: 9443
            - containerPort: 8081
          readinessProbe:
            httpGet: {path: /readyz, port: 8081}
            periodSeconds: 2
            failureThreshold: 1
          resources:
            requests: {cpu: 100m, memory: 64Mi}
            limits: {memory: 128Mi}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: {drop: ["ALL"]}
          volumeMounts:
            - {name: certs, mountPath: /certs, readOnly: true}
      volumes:
        - name: certs
          secret: {secretName: image-guard-tls}
```

- **`maxUnavailable: 0`** keeps all three replicas while a new one starts. The PodDisruptionBudget covers node drains ([[10 - Disruptions, Eviction and Graceful Shutdown]]).
- **The spread is `DoNotSchedule`** and puts the replicas on three nodes if three can take them. With only two nodes the result is two and one, which the rule allows. With `maxSurge: 1` a fourth Pod still fits, because a difference of one is allowed.
- **`nodeTaintsPolicy: Honor`** is needed for that. By default, nodes with taints that the Pod does not tolerate count as empty places. With three workers and a tainted control plane node, the fourth Pod would then stay `Pending`, and with `maxUnavailable: 0` the rolling update would never finish. The replacement for a replica on a dead node would wait in the same way ([[03 - Placement - Affinity, Taints and Topology Spread]]).
- **`terminationGracePeriodSeconds: 45`** is more than the drain of 10 seconds plus up to 30 seconds for running calls.
- **`automountServiceAccountToken: false`.** The handler of version 1 never calls the Kubernetes API, so it gets no credential. Version 2 needs the token: the manager loads its client configuration at the start and exits without one (derived from `ctrl.GetConfigOrDie`).
- **No CPU limit.** Throttling a webhook adds latency to other people's writes.
- **`priorityClassName`** keeps it from being preempted by the workloads it checks.

### Replacing replicas without losing a write

A rolling update of the *webhook* should not fail a single write in the *cluster*. The test puts a small TCP balancer in front of three replicas, in the role of the Service. Twelve clients create Pods while the replicas are replaced one by one. The balancer learns half a second late that a replica is stopping, like a node whose Service rules are updated late. Three variants, ten runs each:

| How a replica stops | Failed writes | Runs with a failure |
|---|---|---|
| At once: `Shutdown` right after the signal | 16 of 20,895 | 8 of 10 |
| Drain: serve for 1 more second, then `Shutdown` | 7 of 29,650 | 3 of 10 |
| Drain, and answer with `Connection: close` meanwhile | **0 of 28,013** | 0 of 10 |

The first row is expected: new connections still arrive at a replica that no longer listens. The second row is less obvious. The API server keeps connections open and reuses them. `Shutdown` closes the idle ones, and if a request is just being sent on such a connection, it is lost. The API server cannot safely repeat a `POST` that may have been processed, so it reports `EOF` or, once, `connection reset by peer`.

The fix is one header. During the drain every answer says `Connection: close`, so the API server gives up each connection that it uses, right after a complete answer. Connections that nobody uses during the drain are closed by `Shutdown` without harm.

> [!info] What this experiment does and does not show
> The numbers are small and depend on this setup: loopback, 0.5 s lag, 1 s drain, TCP balancer. Zero failures in ten runs is not a proof. A real Service refuses or drops the connection instead of accepting and closing it, so the first row can cost whole timeouts there. The race in the second row does not depend on the balancer.

controller-runtime has no drain of its own. A `preStop` hook with `sleep` delays the stop signal and gives you the second row. The header needs a small wrapper around the handler (derived, not tested).

### Rollout order

**Documented** in "Admission Webhook Good Practices" for mutating webhooks: install the server, set `Ignore`, select one test namespace, then create the configuration and widen it step by step. For a *check* there is one more problem: `Ignore` does not stop your webhook from refusing requests. A CEL policy has `Warn` and `Audit` for this. A webhook must bring its own report-only mode:

```go
// Observe lets every request pass, and reports what h would have refused.
func Observe(h Handler) Handler {
	return func(ctx context.Context, req *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error) {
		resp, err := h(ctx, req)
		if err != nil || resp.Allowed {
			return resp, err
		}
		return &admissionv1.AdmissionResponse{
			Allowed:          true,
			Warnings:         []string{"will be refused soon: " + resp.Result.Message},
			AuditAnnotations: map[string]string{"would-refuse": resp.Result.Message},
		}, nil
	}
}
```

In the test the Pod was created, and the client saw `will be refused soon: container "web": image "quay.io/example/web:1" is not from registry.example.com/`. The order that follows:

1. Deploy the server and the certificate. Nothing calls it yet.
2. Create the configurations with `Ignore`, one test namespace, and the server in report-only mode.
3. Widen the selector to all namespaces that are not exempt. Count the audit annotation `would-refuse` until it stays at zero.
4. Turn report-only off, still with `Ignore`.
5. Switch the validating webhook to `Fail` when `apiserver_admission_webhook_fail_open_total` has been flat for a full release cycle.

**Rollback goes the other way:** configuration first, server last. To undo a bad server version, set `Ignore` first, then roll back the Deployment, then restore `Fail`. If the server refuses everything, `Ignore` is not enough, since a refusal is a valid answer. Remove the configuration.

**During an update two versions answer at the same time.** If the mutating part writes something new that the old validating part refuses, Pods fail at random until the update is complete. Ship such changes in two releases: first accept both forms, then write the new one.

## When a CEL policy is enough

The validating rule needs only the object and the old object. So it can be a ValidatingAdmissionPolicy:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: image-guard.example.com
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - operations: ["CREATE", "UPDATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods", "pods/ephemeralcontainers", "pods/dynamic"]
        scope: Namespaced
  variables:
    - name: known
      expression: >-
        oldObject == null ? [] :
        (oldObject.spec.containers + oldObject.spec.?initContainers.orValue([])).map(c, c.image) +
        oldObject.spec.?ephemeralContainers.orValue([]).map(c, c.image)
    - name: knownVolumes
      expression: >-
        oldObject == null ? [] :
        oldObject.spec.?volumes.orValue([]).filter(v, has(v.image)).map(v, v.image.reference)
    - name: images
      expression: >-
        ((object.spec.containers + object.spec.?initContainers.orValue([])).map(c, c.image) +
        object.spec.?ephemeralContainers.orValue([]).map(c, c.image))
        .filter(i, !(i in variables.known)) +
        object.spec.?volumes.orValue([]).filter(v, has(v.image)).map(v, v.image.reference)
        .filter(i, !(i in variables.knownVolumes))
    - name: foreign
      expression: "variables.images.filter(i, !i.startsWith('registry.example.com/'))"
    - name: floating
      expression: >-
        variables.images.filter(i, i.startsWith('registry.example.com/') &&
        !i.contains('@') && !(i.matches(':[^/]+$') && !i.endsWith(':latest')))
  validations:
    - expression: "size(variables.foreign) == 0"
      messageExpression: "'images not from registry.example.com/: ' + variables.foreign.join(', ')"
      reason: Forbidden
    - expression: "size(variables.floating) == 0"
      messageExpression: "'images without a fixed tag or digest: ' + variables.floating.join(', ')"
      reason: Forbidden
  auditAnnotations:
    - key: problems
      valueExpression: "string(size(variables.foreign) + size(variables.floating))"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: image-guard.example.com
spec:
  policyName: image-guard.example.com
  validationActions: ["Deny"]
  matchResources:
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "image-guard"]
```

The test sent the same 13 image names to the Go function and to the API server with this policy, and both gave the same verdict for each one. It also checked an ephemeral container and an image volume, each with good and bad images, and a label change. The refusal reads:

```text
pods "web" is forbidden: ValidatingAdmissionPolicy 'image-guard.example.com' with binding 'image-guard.example.com' denied request: images not from registry.example.com/: quay.io/example/web:1
```

The Pod had a second problem, an image without a tag. The policy reports only the first failed validation, while the webhook listed both. The policy was active 280 ms after the binding was created.

The mirror can be a policy as well:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicy
metadata:
  name: image-mirror.example.com
spec:
  failurePolicy: Ignore
  reinvocationPolicy: IfNeeded
  matchConstraints:
    resourceRules:
      - operations: ["CREATE"]
        apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods"]
        scope: Namespaced
  variables:
    - name: hub
      expression: >-
        object.spec.containers.filter(c, c.image.startsWith('docker.io/') ||
        !c.image.contains('/') || !c.image.split('/')[0].matches('[.:]|^localhost$'))
  mutations:
    - patchType: ApplyConfiguration
      applyConfiguration:
        expression: >-
          Object{
            spec: Object.spec{
              containers: variables.hub.map(c, Object.spec.containers{
                name: c.name,
                image: 'registry.example.com/mirror/docker.io/' +
                  (c.image.replace('docker.io/', '').contains('/') ? '' : 'library/') +
                  c.image.replace('docker.io/', '')
              })
            }
          }
---
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicyBinding
metadata:
  name: image-mirror.example.com
spec:
  policyName: image-mirror.example.com
  matchResources:
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "image-guard"]
```

It also agreed with the Go function on all 13 names. `ApplyConfiguration` merges the container list by `name`, so there are no positions, no escaping and no missing parents. It covers only `containers` here. A complete version repeats the block for init containers. It does not record the original image, does not warn and cannot prefetch.

| Question | Policy | Webhook |
|---|---|---|
| Lines to maintain | About 60 of YAML | About 470 of Go and 145 of YAML |
| Can be down | No | Yes |
| Certificates, replicas, deadlocks | None | This chapter |
| Report-only mode | Built in: `Warn`, `Audit` | You build it |
| Unit tests | Needs an API server, for example envtest | Plain Go |
| Asks another system, reads other objects | No, only `params` | Yes |
| Side effects | No | Possible |
| Full error report, own warnings on success | Limited | Yes |

**Decide by data, not by complexity.** If the answer is in the request, its namespace or a parameter object, use a policy. The documentation recommends the same. If the answer is somewhere else, for example in a signature store, a price list or an ownership database, you need a webhook. For the image guard, I would ship the policy and keep the webhook only if the prefetch or the recorded original image is needed.

## Testing a webhook with envtest

A handler that passes its unit tests can still be wrong: in the rules, the selector, the certificate or the patch. envtest starts a real API server, so the whole path is tested. This helper is the core of the suite:

```go
// serve starts the hook with an arbitrary handler.
func serve(t testing.TB, handler http.Handler) *hook {
	h := newHook(t)
	h.start(t, handler, "127.0.0.1:0")
	return h
}

func (h *hook) client(path string) admissionregistrationv1.WebhookClientConfig {
	return admissionregistrationv1.WebhookClientConfig{URL: ptr.To(h.URL + path), CABundle: h.CA.PEM}
}

// active waits until the API server has seen the configuration and calls h.
func (h *hook) active(t testing.TB, p *corev1.Pod) {
	t.Helper()
	before := h.calls.Load()
	eventually(t, "webhook is called", func() bool { _, _ = dryRun(p); return h.calls.Load() > before })
}
```

- `client` registers the server by `url` instead of `service`, because nothing routes Service addresses in envtest.
- `active` sends dry-run requests until the server is called. A new configuration takes effect with a delay, and a test that does not wait passes or fails by luck.
- For a test of the *absence* of a call, first prove that the webhook is active in the same setup.

Test the files you ship. The suite loads the YAML shown above and changes only the address, the name and the selector. A typo in a match condition is then a failing test.

What each kind of test found here:

| Level | Good for | Cannot see |
|---|---|---|
| Unit test of the rule | Image names, idempotence | Everything else |
| Handler with a recorded request | Decoding, patch content, unknown fields | Whether the patch applies |
| envtest | Rules, conditions, patches, defaults, failure modes, TLS, reinvocation | Service network, kubelet, controllers, node failures |
| Test cluster | Rollout, DNS names, NetworkPolicy, real load | |

## Worked examples

> [!info] How these examples are built
> The first follows the tests of this chapter, with times left out. The second is calculated from the configuration in this chapter and the published timers.

### Example 1: one Pod from request to storage

A user creates the Pod `mutated` with the image `nginx:1.29` in a selected namespace.

1. The API server fills in defaults. `imagePullPolicy` becomes `IfNotPresent`, because the tag is not `latest`.
2. The mutating configuration matches: `CREATE`, `pods`, the namespace is not excluded. The condition `has-foreign-image` is true.
3. `POST /mutate?timeout=1s`. The handler sees no annotations, so its patch has three operations: create the map, replace the image, add the annotation `original-image.example.com/web`. It calls `Prefetch`, because `dryRun` is false.
4. The API server applies the patch and sets defaults again. The object changed, so the built-in plugins run once more. Our webhook has `IfNeeded`, but nothing changed after its call, so it is not called again.
5. The Pod passes type validation.
6. The validating configuration matches. `oldObject` is null, so the condition is true. `POST /validate?timeout=2s` returns `allowed: true` and the audit annotation `problems: "0"`.
7. The Pod is stored. The client receives it with the new image, and a warning.

With `--dry-run=server`, steps 1 to 6 are the same, except that `Prefetch` is not called and nothing is stored. The tests check both.

### Example 2: a node with a webhook replica loses power

Three replicas on three nodes, configuration as above, many Pod creates per second from controllers.

| Time | What happens |
|---|---|
| 0 s | One replica is gone. Its open connections do not answer |
| 0 to 2 s | Validating calls on these connections wait for the timeout of 2 s, then HTTP 500. Mutating calls wait 1 s and are skipped |
| Up to 40 to 60 s | New connections choose the dead replica in about 1 of 3 cases. The affected creates fail after 2 s, and the controllers try again |
| 40 to 60 s | The node is marked, the replica counts as not ready and leaves the Service |
| 340 to 360 s | With the default tolerations the Pod is deleted. Its replacement is in the excluded namespace, so it needs no approval |

A Pod that skipped the *mutating* call because of its timeout keeps `nginx:1.29`. If the validating call then reaches a healthy replica, the Pod is refused, and the ReplicaSet controller creates it again. The result is a delay and not a Pod with the wrong image. That is the value of the pair.

With `timeoutSeconds: 10` for both, each unlucky create would take up to 20 seconds.

## Good practice

**Documented** ("Admission Webhook Good Practices", "Dynamic Admission Control"):

- Use CEL policies when they are enough. Use the schema of a CustomResourceDefinition for your own types.
- Exclude the webhook's own namespace, and avoid loops between webhooks and add-ons.
- Patch only the fields that you need. Make the mutation idempotent.
- Let the mutating webhook fail open, and validate the final state.
- Suppress side effects in a dry run. Reconcile side effects outside the webhook.
- Limit who can write webhook configurations and who can write in the webhook's namespace.
- Test before each minor upgrade of Kubernetes.

**Rule of thumb:**

- **Separate "no" from "I do not know".** The first is `allowed: false`, the second an HTTP error. Test: let the backend of the handler time out, once with `Fail` and once with `Ignore`.
- **Judge only what the request changes.** Test: create an object that breaks the rule before the webhook exists, then change a label.
- **Run your handler on its own output** in a unit test. Test: the second patch is empty.
- **Send the smallest valid object** through every handler, without labels and annotations. Test: the first row of the trap table.
- **Answer before the deadline.** Use about 80% of `timeout`. Test: a slow backend must give your message and not `context deadline exceeded`.
- **Drain with `Connection: close`.** Test: restart the webhook under constant writes and count the errors.
- **Restart one replica after each CA change**, and look for `x509` errors within a minute.
- **Measure calls per minute before you widen a rule.** `apiserver_admission_webhook_request_total` shows them.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| HTTP 500 `add operation does not apply: doc is missing path`, although `Ignore` is set | The patch assumes a map that is absent, or a key contains an unescaped `/` | Create the parent if it is missing, escape keys |
| The user's annotations vanish | The patch always adds an empty map first | Add the map only if it is missing |
| A field is not set, without any error | Misspelled path in the patch of a built-in type | Assert the *result* in a test |
| `Duplicate value` after another webhook was installed | The mutation is not idempotent and ran twice | Look for the element first |
| Pods are refused with `panic: ... [recovered]` despite `Ignore` | A bug in a controller-runtime handler | Fix it. Remove the configuration until then |
| `x509: certificate signed by unknown authority`, days after a rotation | `caBundle` has only the old CA, and the connections were replaced now | Put both CAs into `caBundle` |
| `context deadline exceeded`, but the handler is fast | A dropped connection: firewall, NetworkPolicy, dead node | Test the path from the control plane to the Pod |
| A few `EOF` errors at each update of the webhook | No drain, or a drain without `Connection: close` | See "Replacing replicas" |
| Jobs do not complete during an outage | The webhook matches Pod updates, and the finalizer cannot be removed | A match condition on what really matters |
| The webhook is not called | Namespace not selected, a condition is false, subresource or version not in the rule | Check the filters in their order of evaluation |
| A dry run triggers the side effect | The handler ignores `dryRun` | Check `request.dryRun` |
| Everything is refused, also the repair | Deadlock or a wrong rule | [[13 - Break-Glass and Emergency Access]] |

## Debugging

### Is it me or the connection?

Read the message from the left:

| The message starts with | Meaning | Look at |
|---|---|---|
| `admission webhook "..." denied the request` | Your handler answered | Your rule, or a recovered panic |
| `failed calling webhook "...": failed to call webhook` | The call failed | The last part: `connection refused`, `x509`, `deadline`, `EOF` |
| `failed calling webhook "...": received invalid webhook response` | HTTP worked, the protocol did not | `uid`, version, `patch` with `patchType` |
| `add operation does not apply` and similar | The patch did not fit | The patch, with the smallest object |
| `... resulted in error: no such key` | A match condition | The configuration, not the server |

### Metrics

On the API server, all of them BETA in v1.38.0 except the duration, which is STABLE. These lines are from a test with one working webhook, one dead with `Fail`, and one dead with `Ignore`:

```text
apiserver_admission_webhook_fail_open_total{name="metric-open.example.com",type="validating"} 2
apiserver_admission_webhook_rejection_total{error_type="calling_webhook_error",name="metric-closed.example.com",operation="CREATE",rejection_code="503",type="validating"} 2
apiserver_admission_webhook_rejection_total{error_type="no_error",name="metric-guard.example.com",operation="CREATE",rejection_code="403",type="validating"} 1
apiserver_admission_webhook_request_total{code="200",name="metric-guard.example.com",operation="CREATE",rejected="false",type="validating"} 1
apiserver_admission_webhook_request_total{code="503",name="metric-open.example.com",operation="CREATE",rejected="false",type="validating"} 2
```

Alert on `error_type="calling_webhook_error"` and on any increase of `fail_open_total`. Watch `apiserver_admission_webhook_admission_duration_seconds` against your timeout. The label `code` is 503 for failed calls here, while the client saw 500.

Measure at the API server first. The webhook's own metrics cannot show calls that never arrived. controller-runtime adds `controller_runtime_webhook_requests_total`, `controller_runtime_webhook_latency_seconds`, `controller_runtime_webhook_requests_in_flight`, `controller_runtime_webhook_panics_total` and `certwatcher_read_certificate_errors_total`. Its request counter uses the HTTP status, so a refusal counts as 200.

### Useful steps

1. Send the object with `kubectl apply --dry-run=server -o yaml` and compare. It passes the real webhooks and stores nothing.
2. Log the `uid` of each review with your verdict. Note that it is new for each call, so a reinvocation has another `uid`.
3. Look in the audit log for `mutation.webhook.admission.k8s.io/round_1_index_...`. A `round_1` means that the webhook was called a second time.
4. Look at the certificate that is served *now*, from inside the cluster, with `openssl s_client`. The file on disk and the Secret can be newer.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| CA in envtest | Comment of `WebhookInstallOptions.LocalServingCAData` (controller-runtime v0.25.3): "the CA that can be used to trust the serving certificates" | `setupCA` stores the serving certificate itself there (`pkg/envtest/webhook.go`) | envtest's own webhook setup cannot test a new certificate from the same CA. Make your own CA, as this suite does |
| `add` in patches | "Admission Webhook Good Practices": prefer `add` to `replace`, to avoid replacing a required value | True for lists. For a map member, `add` replaces an existing value (RFC 6902, and the test with the lost annotation) | Look before you `add` a map |

## Checklist

- [ ] A CEL policy cannot do the job, and the reason is written down
- [ ] The rule is a plain function with its own tests
- [ ] The handler separates a refusal from an error, also when a backend is down
- [ ] The answer repeats `uid`, `apiVersion` and `kind`
- [ ] The patch works on an object without labels, annotations and init containers
- [ ] The handler returns an empty patch for its own output
- [ ] Updates of older objects pass if they do not touch the checked fields
- [ ] Side effects are skipped in a dry run and declared in `sideEffects`
- [ ] Timeouts are 1 to 3 seconds, and the handler gives up earlier
- [ ] The webhook does not match its own namespace, its certificate or what it needs to start
- [ ] A renewed certificate is used without a restart
- [ ] A CA change goes through a bundle with both certificates
- [ ] Replicas drain with `Connection: close` before they stop
- [ ] Uninstalling removes the configuration first
- [ ] Alerts exist for failed calls and for calls that failed open
- [ ] envtest runs the shipped YAML, including a slow and a dead server

## Try it yourself

You need a throwaway cluster that you can afford to break, or envtest on your machine.

1. **Find the second call.** Goal: make two mutating webhooks so that the first one is called twice for one Pod. Observe the round numbers in the audit log. Then change one of them so that the second call disappears, without touching `reinvocationPolicy`.
2. **Delay the outage.** Goal: rotate the CA without updating `caBundle`, and predict when the first write fails. Observe how traffic, idle time and the number of API servers change the moment.
3. **Move the rule.** Goal: extend the image guard so that each namespace has its own list of allowed registries. Build it as a policy with parameters and as a webhook. Observe what each does when the list is missing.
4. **Lose nothing.** Goal: replace all replicas of a controller-runtime webhook under constant writes. Observe the number of failed writes before and after you add a drain.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Dynamic Admission Control: `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- Admission Webhook Good Practices: `/docs/concepts/cluster-administration/admission-webhooks-good-practices/`
- Validating Admission Policy: `/docs/reference/access-authn-authz/validating-admission-policy/`
- Mutating Admission Policy: `/docs/reference/access-authn-authz/mutating-admission-policy/`
- Secrets (updates of mounted Secrets): `/docs/concepts/configuration/secret/`
- Container Lifecycle Hooks: `/docs/concepts/containers/container-lifecycle-hooks/`
- Jobs (tracking finalizer): `/docs/concepts/workloads/controllers/job/`

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/mutating/dispatcher.go`, `validating/dispatcher.go`, `request/admissionreview.go`, `errors/statuserror.go`
- `staging/src/k8s.io/apiserver/pkg/util/webhook/client.go`, `authentication.go` (connections and credentials)
- `staging/src/k8s.io/apimachinery/pkg/util/net/http.go` (idle connections), `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/rest.go` (34 seconds)
- `staging/src/k8s.io/api/admission/v1/types.go`, `staging/src/k8s.io/api/admissionregistration/v1/types.go`
- `pkg/controller/job/job_controller.go` (removal of the finalizer)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3: `pkg/webhook/server.go`, `pkg/webhook/admission/`, `pkg/builder/webhook.go`, `pkg/certwatcher/certwatcher.go`, `pkg/internal/httpserver/server.go`, `pkg/envtest/webhook.go`
- cert-manager documentation, "CA Injector", version 1.22, read 2026-12-28
- Helm documentation, "Template Function List", read 2026-12-28
- RFC 6901 (JSON Pointer) and RFC 6902 (JSON Patch)

## Self-check questions

1. Your handler asks a database, and the database is down. What should the handler answer, and what does each `failurePolicy` then do?
2. A patch adds `/metadata/annotations` with an empty map and then a key below it. For which objects is this right, and what happens to the others?
3. Your mutating webhook sets a CPU request "if the user did not set `imagePullPolicy`". Why does it never do anything?
4. A certificate from a new CA was installed on Monday, and writes began to fail on Thursday. What happened, and which order of steps avoids it?
5. A webhook with `Fail` runs well with three replicas. Name two failures that all three share.
6. Why can a webhook lose writes during its own update although it finishes all running calls?
7. The webhook trusts client certificates from the cluster's CA. Why is that not enough to know that the API server is calling?
8. Your rule compares the image with a fixed list. Which form do you choose, and what would change your mind?

> [!success]- Answers
> 1. An HTTP error with a clear text, before the deadline. `Fail` refuses the write with that text, `Ignore` lets it pass and leaves a trace in the audit log and in a metric. `allowed: false` would refuse in both cases.
> 2. For objects without annotations. In all others, `add` replaces the existing map, and the user's annotations are lost without an error.
> 3. `imagePullPolicy` is filled in by defaulting before admission. The webhook always sees a value.
> 4. The API server used its open connections until Thursday and checked the new certificate only on a new one. First put both CAs into `caBundle`, then change the certificate, then remove the old CA.
> 5. For example an expired certificate, a wrong `caBundle`, a bug in the same image, a wrong rule in the configuration, or a blocked network path from the control plane.
> 6. The API server may send a request on an idle connection at the moment the server closes it. It cannot repeat the request safely. Answering with `Connection: close` during a drain empties the connections first.
> 7. That CA also signs the certificates of kubelets and users. Check the name in the certificate, and use a separate CA.
> 8. A ValidatingAdmissionPolicy, since the answer is in the request. A reason to change would be data that is not in the cluster, side effects, or messages that CEL cannot produce.

**Next:** [[03 - Conversion Webhooks and Moving a Type Through Versions]]

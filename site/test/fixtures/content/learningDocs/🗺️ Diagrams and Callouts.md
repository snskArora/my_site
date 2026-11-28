#diagrams #obsidian

Learning docs use callouts and Mermaid diagrams a lot, so this note has one of each kind.

## Callouts

> [!note]
> A note with the default title.

> [!summary] An alias of abstract
> Summary body with `code`.

> [!success]+ Open but foldable
> Starts open.

> [!danger]- Closed and foldable
> Starts closed.

> [!question] Nested
> Outer body.
>
> > [!example] Inner
> > Inner body.

> [!custom-type] Unknown types look like notes
> Body.

> [!info] Title only

## Diagrams

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as Server
  A->>S: push batch
  S-->>A: 204
```

```mermaid
erDiagram
  DEVICE ||--o{ FIX : reports
  FIX { float lat float lon }
```

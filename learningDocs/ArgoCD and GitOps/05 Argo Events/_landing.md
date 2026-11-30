#argocd #events #multi-tenancy #scaling

# Argo Events

> [!abstract] What you will learn
> - Why event-driven automation is a different problem from GitOps reconciliation and from pipelines, and how the EventSource, EventBus, Sensor and trigger fit together.
> - How the EventBus carries events, which implementations it has, and what that means for delivery, duplicates and data loss.
> - How EventSources receive events from outside the cluster, and how each webhook-style source authenticates its callers.
> - How Sensors match, filter and combine events, and how triggers turn them into Workflows and other Kubernetes actions.
> - Which identities an installation has, what authoring a Sensor or EventSource lets someone do, and why event data is untrusted input.
> - How to run, scale, monitor and upgrade Argo Events, using Argo Events v1.9.11.

This module covers Argo Events at v1.9.11. It starts with the problem Argo Events solves and the four building blocks, then covers the EventBus that connects them, the EventSources that receive events and the Sensors and triggers that act on them. It ends with the security model and day-two operation. Each chapter traces behaviour through the Argo Events source at v1.9.11.

## Reading order

1. [[01 - Event-Driven Architecture with Argo Events]]: why is event-driven automation a different problem from reconciliation, what are the four building blocks, and how does an event travel from an HTTP request to a running Workflow?
2. [[02 - The EventBus]]: how does the bus hold and deliver events, which implementation should you choose, and what does each choice mean for lost or duplicated events?
3. [[03 - EventSources and Webhook Authentication]]: how does an EventSource work, which sources scale how, and which webhook sources verify their callers?
4. [[04 - Sensors, Dependencies and Filters]]: how does a Sensor decide which events matter, in which order does it evaluate them, and why did an event not fire a trigger?
5. [[05 - Triggers and Trigger Conditions]]: when does a trigger fire, what does it create from which event fields, and what happens on failure?
6. [[06 - Argo Events Security and Service Accounts]]: which identities exist, what does authoring a Sensor or EventSource allow, and how do you give each the smallest service account?
7. [[07 - Argo Events HA, DR and Operations]]: which components sit on the event path, how does each fail over, what do you lose in a failure, and what do you monitor and alert on?

Chapter 1 gives the model and the path of one event, and everything else builds on it. Chapters 2 to 5 follow that path: the bus, the sources in front of it, the sensors behind it and the triggers they fire. Chapter 6 is about identity and untrusted input across all of those pieces, and chapter 7 is the day-two chapter. For the attack view of webhook EventSources, see [[08 - Threat Model - Argo Events Webhooks]].

## You are ready to move on when…

- You can say why "a commit arrived" is not a desired state, name the four building blocks, and say how `eventSourceName` and `eventName` identify an event.
- You can say why each namespace needs an EventBus, why you would choose JetStream, and why `streamConfig` changes do not apply to a running bus.
- You can name which webhook sources verify callers and which verify nothing, and say what `authSecret` adds.
- You can list the order in which a Sensor evaluates an event, and say why string data filters need anchoring.
- You can explain what `conditions` do with and without `&&`, and why `retryStrategy` does nothing unless `atLeastOnce` is true.
- You can say what authoring a Sensor or EventSource lets the author do, and why event data must be treated as untrusted.
- You can say which components are on the event path and which only on the control path, and how a Sensor fails over.
- You can say what a controller upgrade does to every EventSource and Sensor, and which failures you would alert on.

## Module wrap-up

### What changed in your mental model?

Before: Argo Events is a webhook receiver that starts Workflows. After: it is a pipeline of declarative parts. An EventSource adapts an outside system and publishes CloudEvents, the EventBus buffers them, a Sensor filters and combines them, and a trigger acts. The controller only creates and watches those parts and is not on the event path. The CRDs accept almost anything at admission, so validation, authentication and least privilege are things you add deliberately.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what happens between a Git server posting a push and a Workflow starting: which pod receives the request, what it checks, where the event waits, how the Sensor filters it and fills in the trigger, and what happens if the Sensor pod restarts at that moment.

### What to build next

Read [[06 Image Updater and Promotion/_landing]] next for the next module, or go back to [[04 Argo Workflows/_landing]] to see the run-to-completion engine that Argo Events most often triggers.

**Next:** [[01 - Event-Driven Architecture with Argo Events]]

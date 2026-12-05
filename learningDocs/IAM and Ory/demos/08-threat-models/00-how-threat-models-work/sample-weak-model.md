# Threat model: internal dashboard login (deliberately weak sample for tmlint)

## The system under review

An internal dashboard behind Kratos on `auth.example.com`.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Session cookies | Each one is a login |
| A2 | User data | Personal data |
| A3 | The Kratos admin API | Can create identities |

## 2. Actors

| ID | Actor | Position | Capability |
|---|---|---|---|
| M1 | A hacker | Internet | Hacking |

## 3. Trust boundaries

| ID | Boundary | Flows |
|---|---|---|
| B1 | Internet to gateway | F1 |
| B2 | Gateway to dashboard | F2 |

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B1; I | SQL injection | A2 |
| T2 | B1 | XSS | A1 |
| T3 | B9; S | Session hijacking | A1 |
| T4 | B1; T | Tampering with requests | A2 |

## 5. Impact

| ID | If it succeeds |
|---|---|
| T1, T2, T3 | Data breach |
| T4 | Bad data |

## 6. Controls

| ID | Control |
|---|---|
| C1 | Use a WAF (T1 to T3) |

## 7. Detection signals

| ID | Signal |
|---|---|
| D1 | WAF alerts (T1, T2, T3, T4) |

## 8. Residual risks

None.

## Verifying the model: none yet

Not run.

#haulpass #golang #homelab

File sync with a customs desk. Haul -> verify -> record. No pass, no stamp.

haulpass copies files to servers I own, and it refuses to call a file done until the far side has read it back off its own disk and the hash matches the original. Only then does the file get a line in the ledger. This series is the story of building it: a 62-line bash script that worked fine, an AI agent that answered my first request with fourteen questions, and a growing list of things I was sure were bugs.

The code lives at [github.com/snskArora/haulpass](https://github.com/snskArora/haulpass).

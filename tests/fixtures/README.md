# Fixtures

JSONL, one JSON object per line, parsed by `simulator/scenario.ts`.

- Line 1 is a header: `{"fixture": "...", "synthetic": true, "firmware": "...", "source": "..."}`.
- Every next line is an event with `at` (milliseconds from the start) and either `topic` + `payload` (+ optional `retain`) or `action` (`connect`, `disconnect`, `silence`).

`synthetic/` holds hand-written fixtures. `captured/` (package D) will hold anonymised recordings of a physical bridge, with the firmware versions in the header. Never mix the two, and never commit serial numbers, IP addresses, Wi-Fi names or credentials.

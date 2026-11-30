# Ask your agent

A person asks their own agent a question in the rail on the right and gets an answer from the real model. Only they see it.

## Sub-features

- `agent-ask` asks from the rail.
- `agent-answer` gets an answer from the model, not a stand-in.

## How to get to it (user POV)

- Type in **Ask your agent** at the bottom of the rail and press Enter.

## Driving it with drive.mjs (journey `agent`)

Preconditions:

- Signed in. `OPENAI_API_KEY` is in the repository's `.env` (doctor says "OpenAI key present").

- **Ask.** `getByLabel('Ask your agent').fill('What is 2 + 2? Reply with the number only.')`, then press Enter.
- **Proof.** `.rail .rail-answer` appears within 90 s and contains `4`. An answer that says the agent is not connected, OpenAI is busy, or a limit was reached fails the journey with those words.

## Gotchas

- This uses real OpenAI tokens: a few thousand per run.
- The answer element also holds its action buttons (Share, Use as my reply), so match the number rather than the whole text.
- When OpenAI fails, the server retries for up to 45 s and then may answer through the Nous fallback (`NOUS_API_KEY`). Either is a pass if it answers 4.

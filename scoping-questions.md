# AI Participant — Scoping Questions

We need these answers before we commit to a delivery date. The current spec (v0.2) describes a full two-provider system; depending on the answers, the first usable version is roughly 4 to 12 weeks of work.

Each question lists the options we see and what the answer decides. Pick an option or write your own. Questions marked **(blocking)** must be answered before development starts.

## 1. Deadline and event

1.1 **(blocking)** What is the first event where the AI participant must work live?
- Options: Splintercon on a specific date · an internal demo first · no fixed date
- Decides: the hard deadline and how much of the spec fits before it
- Answer:

1.2 How many sessions, and how long?
- Options: one panel of 30–60 min · several panels in one day · multi-day
- Decides: whether connection limits, reconnects and long-session stability are MVP work
- Answer:

1.3 Can we run a full rehearsal at the venue with the real mixer before the event?
- Options: yes, date: … · only a remote audio check · no
- Decides: whether the mix-minus setup is verified, or a fallback mode is mandatory
- Answer:

1.4 Who operates the dashboard during the session?
- Options: the moderator on stage · a separate operator backstage · someone from our team
- Decides: dashboard design and how much on-stage risk control the UI must provide
- Answer:

1.5 Is there a demo or review milestone before the event?
- Options: yes, date: … · no
- Decides: order of work; we would build a showable vertical slice first
- Answer:

## 2. Goal and success

2.1 **(blocking)** What is this pilot for?
- Options: a one-time Splintercon experience · a research experiment we will write about · the first version of a product we will reuse at other events
- Decides: how much we invest in robustness, deployment and code quality vs. speed
- Answer:

2.2 **(blocking)** What would make you call the pilot a success?
- Options: the audience found the AI's questions useful · it worked without embarrassing failures · we learned how the providers compare · other
- Decides: what we measure and optimise for
- Answer:

2.3 Who judges the quality of the AI's questions, and how?
- Options: the moderator after each session · a short audience survey · internal review of transcripts
- Decides: whether we build feedback or rating tools
- Answer:

2.4 Is a text-only fallback (AI response shown on a screen, no voice) acceptable?
- Options: yes · no, voice is essential
- Decides: whether voice is a must-have for the first release
- Answer:

## 3. Providers

Supporting both OpenAI Realtime and an Anthropic pipeline roughly doubles the core work: they are two different architectures (audio-to-audio vs. speech-to-text → text model → text-to-speech).

3.1 **(blocking)** Must both providers be available at the first event?
- Options: both, moderator chooses · one is enough, the other later · we only need to compare them in testing
- Decides: whether the first release is one architecture or two
- Answer:

3.2 Why do we want provider choice?
- Options: compare answer quality · vendor independence · a partner or funder requirement · fallback if one fails
- Decides: whether a single pipeline with a switchable text model (Claude or GPT) is enough
- Answer:

3.3 If only one: which matters more — fast response (~3 s) or control over what the AI says (text visible before speaking, ~6 s)?
- Options: speed (OpenAI Realtime) · control (pipeline)
- Decides: which architecture we build first
- Answer:

3.4 Is it acceptable for audio to go to OpenAI even when Anthropic is the selected "brain"?
- Options: yes · no, we need a non-OpenAI speech vendor
- Decides: extra integration work for alternative speech recognition and voice
- Answer:

## 4. On-stage behaviour and risk

The biggest live risk is the AI saying something wrong or awkward in front of an audience. These answers set how much protection we build.

4.1 **(blocking)** May the AI speak without a human reading its answer first?
- Options: yes, the Stop button is enough · no, the operator approves each answer before it is spoken · offer both modes
- Decides: preview-and-approve flow (the spec currently defers it to a later version)
- Answer:

4.2 Which languages will be spoken on stage, and in which language should the AI answer?
- Options: English only · one other language: … · mixed languages in one session
- Decides: speech recognition setup and prompt design
- Answer:

4.3 How long may one AI response be?
- Options: one sentence · about 20–30 seconds · up to about 45 seconds
- Decides: prompt limits and the cut-off timer (the spec's 120-word answer takes ~48 s, longer than its own 45 s cut-off)
- Answer:

4.4 What should the AI be called, and how should it sound?
- Options: named persona · neutral "AI participant" · specific voice
- Decides: voice selection and prompt
- Answer:

4.5 Are there topics, names or statements the AI must avoid?
- Options: no special rules · yes, list: …
- Decides: content rules in the prompt and in testing
- Answer:

4.6 Does the AI need to know about earlier panels at the same conference?
- Options: no, each panel stands alone · yes
- Decides: cross-session memory, which the spec excludes
- Answer:

## 5. Data, privacy and budget

5.1 **(blocking)** Are we allowed to send the live discussion audio and transcripts to OpenAI and/or Anthropic?
- Options: yes · yes, with a zero-retention agreement · needs legal/partner approval first
- Decides: whether the project can proceed as specified, and which accounts/settings we need
- Answer:

5.2 Will speakers and the audience be told in advance, and who handles consent?
- Options: organisers announce it · speakers sign off individually · not needed
- Decides: consent wording and any opt-out mechanism
- Answer:

5.3 Should we keep transcripts or recordings after the session?
- Options: nothing kept · transcript journal exported by the operator · full recordings for research
- Decides: storage, retention and privacy work
- Answer:

5.4 What is the budget for API usage, and whose accounts/billing do we use?
- Options: amount per event: … · existing organisation accounts · new accounts needed
- Decides: whether continuous Realtime audio (costly over hours) is affordable, and setup time
- Answer:

5.5 Where should it be hosted, and who maintains it after the event?
- Options: our existing infrastructure · simple cloud hosting · run from a laptop for the pilot · nobody, it is one-off
- Decides: deployment, authentication and operational work
- Answer:

## 6. Scope options (to choose from once the above is answered)

Rough engineering estimates for one developer; to be refined after answers.

| Option | What is included | Rough effort |
| --- | --- | --- |
| A. Minimal pilot | One pipeline (speech-to-text → text model → voice), switchable Claude/GPT, three commands, Stop, preview before speaking, journal export | ~4–5 weeks |
| B. Pilot + Realtime | Option A plus an OpenAI Realtime mode for faster responses | ~7–8 weeks |
| C. Full spec v0.2 | Both architectures, full failure recovery, reconnects, metrics, hardened deployment | ~10–12 weeks |

Which option fits the deadline and the goal?
- Answer:

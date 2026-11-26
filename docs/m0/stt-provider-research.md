# M0 — Streaming speech-to-text provider research

Status: desk research, 2026-11-26. Companion to [TECH_DESIGN.md](../TECH_DESIGN.md) section 3.2 and the bake-off harness in [`scripts/bakeoff/`](../../scripts/bakeoff/README.md).

**How to read this.** Every claim was read on the provider's live official documentation or pricing page on 2026-11-26 and has the page linked next to it. Nothing here was tested against a live API: no keys were available, so no audio has been sent to any provider. Items marked **UNCONFIRMED** could not be found on an official page. Accuracy on accented English cannot be judged from documentation at all; that is what the bake-off is for.

## 1. Outcome

| Candidate | Verdict | In harness |
|---|---|---|
| Deepgram (Nova-3) | Meets every hard requirement on paper, including two channels plus speaker separation in one connection. | yes |
| Speechmatics (Enhanced) | Meets every hard requirement on paper, including two channels plus speaker separation in one connection. | yes |
| AssemblyAI (STT 3.7 Realtime) | Meets the requirements with two caveats: live speaker separation is labelled beta, and there is no two-channel session, so the harness opens one connection per channel. | yes |
| Soniox (stt-rt-v6) | Meets the requirements with one caveat: per-channel output for two-channel audio is not documented, so the harness opens one connection per channel. Cheapest by a wide margin. | yes |
| ElevenLabs (Scribe v3 Live) | **Added.** Not on the original list. Released 2026-11-09 with live speaker separation, key terms and mixed-language support at a low price. Several protocol details are thinly documented, so treat its adapter as the least certain. | yes |

No candidate was dropped. Other providers checked and not added are in section 5.

Things that differ from what the design assumed, and matter:

- **Deepgram's newer "Flux" model is not suitable**: it has no speaker separation and Deepgram itself marks it as not for meeting transcription ([Flux vs Nova-3](https://developers.deepgram.com/docs/flux/flux-nova-3-comparison)). The harness uses Nova-3.
- **Deepgram keeps audio to improve its models by default.** The harness always sends `mip_opt_out=true` ([Your data](https://developers.deepgram.com/trust-security/your-data)).
- **AssemblyAI bills for the time the connection is open, not the audio sent**, and add-ons apply to the whole session ([Billing](https://www.assemblyai.com/docs/billing-and-pricing.md)).
- **Two connections double the cost** for AssemblyAI, Soniox and ElevenLabs in the two-channel (online / hybrid) scenarios. Deepgram also bills two channels as twice the duration ([Deepgram pricing](https://deepgram.com/pricing)). Speechmatics' two-channel billing is UNCONFIRMED.
- **Speechmatics' newest models (Melia 1, Oak 1) cannot take a custom dictionary in real time**, which is a hard requirement, so P0 uses the Enhanced model; Melia 1 is the route to mixed-language meetings later ([Models](https://docs.speechmatics.com/speech-to-text/models)).

## 2. Comparison

Prices are list, pay-as-you-go, US dollars per hour of audio **per channel/connection**, for the configuration the harness uses (speaker separation and key terms on).

| | Deepgram | Speechmatics | AssemblyAI | Soniox | ElevenLabs |
|---|---|---|---|---|---|
| Model used | `nova-3` | `enhanced` | `assemblyai-stt-3-7-realtime` | `stt-rt-v6` | `scribe_v3_live` |
| Streaming API | WebSocket `wss://api.deepgram.com/v1/listen` [ref](https://developers.deepgram.com/reference/speech-to-text/listen-streaming) | WebSocket `wss://eu.rt.speechmatics.com/v2` (also `us`, `au`, `global`) [ref](https://docs.speechmatics.com/api-ref/realtime-transcription-websocket) | WebSocket `wss://streaming.assemblyai.com/v3/ws` (EU/US hosts available) [ref](https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket.md) | WebSocket `wss://stt-rt.soniox.com/transcribe-websocket` (EU/JP/IN hosts) [ref](https://docs.soniox.com/api-reference/stt/websocket-api) | WebSocket `wss://api.elevenlabs.io/v1/speech-to-text/realtime` [ref](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime) |
| Partial results | Yes, `interim_results=true` [ref](https://developers.deepgram.com/reference/speech-to-text/listen-streaming) | Yes, `enable_partials` [ref](https://docs.speechmatics.com/speech-to-text/realtime/output) | Yes, non-final `Turn` messages [ref](https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket.md) | Yes, non-final tokens [ref](https://docs.soniox.com/stt/rt/real-time-transcription) | Yes, `partial_transcript` [ref](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime) |
| Word timestamps | Yes [ref](https://developers.deepgram.com/reference/speech-to-text/listen-streaming) | Yes [ref](https://docs.speechmatics.com/speech-to-text/realtime/output) | Yes, ms from stream start [ref](https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket.md) | Yes, per token (word or sub-word) [ref](https://docs.soniox.com/stt/concepts/timestamps) | Yes on committed text (`include_timestamps`); on partials only as draft words, described in the guide but not the reference [ref](https://elevenlabs.io/docs/eleven-api/guides/cookbooks/speech-to-text/realtime/diarization) |
| Live speaker separation in streaming | Yes, `diarize_model=latest`. Streaming uses the older v1 diarizer; the newer v2 is batch-only [ref](https://developers.deepgram.com/docs/diarization). Speaker on partial results UNCONFIRMED | Yes, `diarization: speaker` [ref](https://docs.speechmatics.com/speech-to-text/realtime/realtime-diarization) | Yes, **beta**, `speaker_labels=true`. Short turns get a placeholder label; first turns may be wrong [ref](https://www.assemblyai.com/docs/streaming/label-speakers-and-separate-channels.md) | Yes, up to 15 speakers; less accurate than batch; endpoint detection lowers its accuracy [ref](https://docs.soniox.com/stt/concepts/speaker-diarization) | Yes, `diarize=true` (this model only); later `speakers_merged` events re-label earlier words [ref](https://elevenlabs.io/docs/eleven-api/guides/cookbooks/speech-to-text/realtime/diarization). Max speakers UNCONFIRMED |
| Two channels in one streaming session | Yes, `channels=2&multichannel=true`, results tagged per channel [ref](https://developers.deepgram.com/docs/multichannel). Combined with speaker separation: documented generally [ref](https://developers.deepgram.com/docs/multichannel-vs-diarization), not stated for streaming specifically | Yes, `diarization: channel_and_speaker`, max 2 channels on the hosted service [ref](https://docs.speechmatics.com/speech-to-text/realtime/realtime-diarization) | **No.** Docs recommend one session per channel [ref](https://www.assemblyai.com/docs/streaming/label-speakers-and-separate-channels.md) | **UNCONFIRMED.** `num_channels` exists but no per-channel output is documented [ref](https://docs.soniox.com/api-reference/stt/websocket-api). Harness uses one session per channel | **UNCONFIRMED.** Harness uses one session per channel |
| Key terms / custom vocabulary | `keyterm` (repeatable), 500 tokens total, 20–50 terms advised [ref](https://developers.deepgram.com/docs/keyterm) | `additional_vocab` with optional `sounds_like`, up to 1000 recommended [ref](https://docs.speechmatics.com/speech-to-text/features/custom-dictionary) | `keyterms_prompt`, max 100 terms of ≤50 characters [ref](https://www.assemblyai.com/docs/streaming/prompting-and-keyterms.md) | `context.terms`, within an 8,000-token context [ref](https://docs.soniox.com/stt/concepts/context) | `keyterms`; how the list is encoded in the URL is UNCONFIRMED [ref](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime) |
| Languages | ~104 single languages on Nova-3 (count from the table) [ref](https://developers.deepgram.com/docs/models-languages-overview) | 56 codes in the table; the page does not split real-time from batch [ref](https://docs.speechmatics.com/speech-to-text/languages) | 32 in streaming [ref](https://www.assemblyai.com/docs/streaming/multilingual-transcription.md) | 60 [ref](https://docs.soniox.com/stt/concepts/supported-languages) | "90+" (vendor figure) [ref](https://elevenlabs.io/docs/overview/capabilities/speech-to-text) |
| Automatic language detection in streaming | Yes via `language=multi` (55 languages), per-word language returned but may be absent [ref](https://developers.deepgram.com/docs/multilingual-code-switching). The separate `detect_language` feature is batch-only [ref](https://developers.deepgram.com/docs/language-detection) | Not with Enhanced: `language: auto` is batch-only. Yes with `model: melia-1` + `language: multi`, per-word language; fixed bilingual packs (e.g. `cmn_en`) also exist [ref](https://docs.speechmatics.com/speech-to-text/languages) | Yes. Code-switches across the 32 languages by default; `language_detection=true` reports the language per turn [ref](https://www.assemblyai.com/docs/streaming/multilingual-transcription.md) | Yes, per token, languages can be mixed freely [ref](https://docs.soniox.com/stt/concepts/language-identification) | Yes. Auto-detect by default; `multilang_mode` for switches mid-sentence [ref](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/language-options) (read through a search summary only) |
| Retention / training | **Kept and used for model improvement by default.** `mip_opt_out=true` per request gives zero retention [ref](https://developers.deepgram.com/trust-security/your-data). Price effect of opting out UNCONFIRMED | Real-time audio never stored, transcripts discarded. Training is opt-in (for a 33% discount) [ref](https://docs.speechmatics.com/administration/security-and-compliance), [pricing FAQ](https://www.speechmatics.com/pricing) | Used for training unless you opt out; the opt-out toggle needs a paid plan. Opted out (or on the EU endpoint) streaming data is not retained [ref](https://www.assemblyai.com/docs/data-retention-and-model-training.md), [controls](https://www.assemblyai.com/docs/data-controls.md). Default retention period UNCONFIRMED | Real-time audio and transcripts not stored and never used for training [ref](https://docs.soniox.com/security-and-privacy) | **UNCONFIRMED** (not researched to a primary page; check before sending real meetings) |
| List price per hour (one channel) | $0.29 Nova-3 (promo; was $0.46) + $0.12 speaker separation + $0.078 key terms = **$0.49** [ref](https://deepgram.com/pricing) | **$0.80** Enhanced, speaker separation included ($0.45 Standard, $0.40 Melia 1) [ref](https://www.speechmatics.com/pricing) | $0.30 + $0.12 speaker separation = **$0.42**, key terms included, billed on connection time [ref](https://www.assemblyai.com/pricing) | **≈ $0.12**, everything included (token-priced) [ref](https://soniox.com/pricing) | $0.22 + $0.05 key terms = **$0.27** [ref](https://elevenlabs.io/pricing/api) |
| Cost of a two-channel meeting hour | **$0.98** (billed per channel) | $0.80 if billed per session, $1.60 if per channel — UNCONFIRMED | **$0.84** (two sessions) | **≈ $0.24** (two sessions) | **$0.54** (two sessions) |
| Free allowance | $200 credit, no card [ref](https://deepgram.com/pricing) | $100 credit, no card, 2 concurrent sessions [ref](https://www.speechmatics.com/pricing) | $50 credit, no card [ref](https://www.assemblyai.com/pricing) | None found; free credits appear to have been discontinued (UNCONFIRMED) | UNCONFIRMED |

## 3. Language extensibility (TECH_DESIGN section 8.1)

What each adapter declares as `supportedLanguages` / `supportsAutoDetect`, and what `language: 'auto'` maps to:

| Provider | Step 2: pick another single language | Step 3: mixed-language meeting (`'auto'`) | Language tagged on output |
|---|---|---|---|
| Deepgram | `language=<code>` | `language=multi` (Nova-3 Multilingual, $0.35/h base) | per word, sometimes missing |
| Speechmatics | `language: <code>` | Needs a different model: `melia-1` + `language: multi`, which **drops the custom dictionary**. Adapter switches model automatically and ignores key terms in this mode. | per word (Melia 1 only) |
| AssemblyAI | `language_codes=["<code>"]` | default behaviour + `language_detection=true` | per turn, on final turns |
| Soniox | `language_hints: ["<code>"]` | `enable_language_identification: true`, no hints | per token |
| ElevenLabs | `language_code=<code>` | omit `language_code`, `multilang_mode=true`, `include_language_detection=true` | per committed segment |

No candidate blocks steps 2 and 3. Speechmatics is the only one where mixed-language mode costs a hard requirement (custom vocabulary).

## 4. Per-provider notes

### Deepgram
- Auth `Authorization: Token <key>`; short-lived tokens via `POST /v1/auth/grant` for the M5 proxy ([token auth](https://developers.deepgram.com/guides/fundamentals/token-based-authentication)).
- Raw audio: `encoding=linear16&sample_rate=16000&channels=N`. For two channels the harness sends interleaved samples; the docs do not say "interleaved" explicitly (UNCONFIRMED) ([multichannel](https://developers.deepgram.com/docs/multichannel)).
- Send at no more than 1.25x real time; 20–100 ms chunks recommended ([limits](https://developers.deepgram.com/docs/recovering-from-connection-errors-and-timeouts-when-live-streaming-audio), [latency](https://developers.deepgram.com/docs/measuring-streaming-latency)).
- With speaker separation, pay-as-you-go concurrency is 50 streams ([rate limits](https://developers.deepgram.com/reference/api-rate-limits)).
- Speakers are numbered per channel when both features are on ([multichannel vs diarization](https://developers.deepgram.com/docs/multichannel-vs-diarization)).
- Promo price end date UNCONFIRMED.

### Speechmatics
- Auth `Authorization: Bearer <key>`; temporary keys via `POST https://mp.speechmatics.com/v1/jwts?type=rt` ([auth](https://docs.speechmatics.com/get-started/authentication)).
- `operating_point` is deprecated; use `transcription_config.model` ([models](https://docs.speechmatics.com/speech-to-text/models)).
- Two channels are sent as `AddChannelAudio` JSON messages with base64 audio ([real-time diarization](https://docs.speechmatics.com/speech-to-text/realtime/realtime-diarization)).
- `max_delay` (0.7–4 s) trades accuracy against how quickly text becomes final; the harness uses 2 s with partials on ([reference](https://docs.speechmatics.com/api-ref/realtime-transcription-websocket)).
- Vocabulary items longer than 6 words are dropped ([custom dictionary](https://docs.speechmatics.com/speech-to-text/features/custom-dictionary)).
- The reference documents message schemas but no full sample `AddTranscript` payload; the adapter's parser is built from the field lists.
- ISO 27001, SOC 2 Type II, HIPAA ([security](https://www.speechmatics.com/security)).

### AssemblyAI
- Auth `Authorization: <key>` (no `Bearer`); temporary tokens via `POST https://token.assemblyai.com/v1/token` ([token](https://www.assemblyai.com/docs/streaming/api-spec/generate-streaming-token.md)).
- Model names changed: `assemblyai-stt-3-7-realtime` is the one recommended for note-takers ([select model](https://www.assemblyai.com/docs/streaming/select-the-speech-model.md)). Unknown query parameters are silently ignored, so the adapter checks the model echoed in the `Begin` message ([message sequence](https://www.assemblyai.com/docs/streaming/message-sequence.md)).
- Audio chunks must be 20–1000 ms and not faster than real time, or the session closes with code 3007 ([errors](https://www.assemblyai.com/docs/streaming/common-session-errors-and-closures.md)).
- The placeholder speaker label is `PENDING` in the guide and `UNKNOWN` in the reference; the adapter treats both as "no speaker yet".
- Always send `Terminate`: an abandoned session is billed until it times out (up to 3 h) ([billing](https://www.assemblyai.com/docs/billing-and-pricing.md)).
- These pages were read through a summarising fetcher; field names should be checked against the [machine-readable spec](https://www.assemblyai.com/docs/api-reference/specs/streaming.yaml) on the first live run.

### Soniox
- Auth `Authorization: Bearer <key>` on the WebSocket upgrade. Putting `api_key` in the first message is deprecated and refused from 2027-01-15 ([auth](https://docs.soniox.com/authentication/websocket-authentication)). Auth failures arrive as an error message after the socket opens.
- Current model `stt-rt-v6` (released 2026-11-03); `stt-rt-v5` is removed on 2026-12-15 ([models](https://docs.soniox.com/stt/models)).
- Output is a token stream: final tokens are sent once; non-final tokens are re-sent and may change. An `<end>` token marks the end of an utterance when endpoint detection is on ([real-time](https://docs.soniox.com/stt/rt/real-time-transcription), [endpoint detection](https://docs.soniox.com/stt/rt/endpoint-detection)).
- End the stream with an empty text frame; streams are capped at 300 minutes; idle streams die after 20 s without a message ([limits](https://docs.soniox.com/stt/rt/limits-and-quotas), [keepalive](https://docs.soniox.com/stt/rt/connection-keepalive)).
- SOC 2 Type 2, ISO 27001, HIPAA; data residency per project in US/EU/JP/IN ([security](https://docs.soniox.com/security-and-privacy), [residency](https://docs.soniox.com/data-residency)).

### ElevenLabs (added)
- Why added: a new model (changelog 2026-11-09) that has live speaker separation with retroactive merge events, a key-term library, mixed-language support and the second-lowest price. The vendor claims 44% lower error than its previous real-time model; that claim is the vendor's own and untested here.
- Auth `xi-api-key` header; single-use `token` query parameter for clients ([reference](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime)).
- Audio is sent as base64 inside JSON (`input_audio_chunk`), not binary frames.
- With speaker separation on, a segment arrives twice: first as committed text, then as a `diarized_transcript` with speaker ids. The adapter reports the diarized message as the final, so its "time to final" includes the wait for speaker labels ([diarization guide](https://elevenlabs.io/docs/eleven-api/guides/cookbooks/speech-to-text/realtime/diarization)).
- UNCONFIRMED: URL encoding of `keyterms`, maximum speakers, session time limit, concurrency limits, retention/training policy, free allowance. Draft words on partials are in the guide but not the reference schema.

## 5. Other providers checked and not added

| Provider | Why not | Source |
|---|---|---|
| Gladia (live) | Speaker separation is "async only" | [pricing](https://www.gladia.io/pricing), [live features](https://docs.gladia.io/chapters/live-stt/features) |
| OpenAI Realtime transcription | No word timestamps or speaker separation in streaming; the diarizing model is file-only | [realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription), [speech to text](https://developers.openai.com/api/docs/guides/speech-to-text) |
| Google Speech-to-Text v2 (Chirp 3) | gRPC rather than WebSocket; no word timestamps or speaker separation in streaming | [Chirp 3](https://docs.cloud.google.com/speech-to-text/v2/docs/chirp_3-model) |
| Azure AI Speech | SDK only (no documented WebSocket protocol); key terms, word timestamps and two-channel input with live speaker separation UNCONFIRMED | [diarization quickstart](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/get-started-stt-diarization) |
| AWS Transcribe streaming | Meets every requirement on paper (speaker labels, vocabulary, exactly two channels billed once, ~$0.60/h) but it is an older model family with heavier integration (signed URLs, binary event framing). Reasonable sixth candidate if native two-channel proves decisive. Whether speaker labels combine with channel identification is UNCONFIRMED | [API](https://docs.aws.amazon.com/transcribe/latest/APIReference/API_streaming_StartStreamTranscription.html), [diarization](https://docs.aws.amazon.com/transcribe/latest/dg/diarization.html), [pricing](https://aws.amazon.com/transcribe/pricing/) |
| Rev.ai streaming | No speaker field in streaming responses | [responses](https://docs.rev.ai/api/streaming/responses/) |

## 6. Open items the bake-off must settle

1. Accuracy on the user's real accented-English meetings, and name/jargon accuracy with key terms — not answerable from docs.
2. Speaker-label stability live, especially Deepgram's v1 streaming diarizer, AssemblyAI's beta and ElevenLabs' retroactive merges.
3. Whether Deepgram returns speaker ids on partial results, and whether multichannel + speaker separation really works together in streaming.
4. Whether Soniox and ElevenLabs do anything useful with two-channel input in one session (not tried by the harness; it uses two sessions).
5. Speechmatics two-channel billing.
6. Real delay to first text and to final text for each provider at the settings used.
7. ElevenLabs data-retention terms before any real meeting audio is sent to it.

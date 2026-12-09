# Phone calls on mobile: product and technical plan

Status: plan for review, 2026-12-08. Nothing is built. Facts marked **(to confirm)** are from memory and are checked in the spike (P0) before anything depends on them.

## 1. What it is

A phone app (iPhone first, Android later) in which you make and receive ordinary phone calls and see live captions of both sides, with the same per-turn translate button, key points and after-call notes as the desktop app.

Decisions made by the user (2026-12-08):

| Topic | Decision |
|---|---|
| Platform | iPhone first; must extend to Android |
| How audio reaches the app | Calls are placed and received **inside the app**, over the internet, through a phone service |
| Call types | Outgoing and incoming phone calls first; calls in other apps (WhatsApp, WeChat, Zoom) later |
| Region | United States |

## 2. Why calls must go through the app

- **iPhone:** no app can hear a call made with the built-in Phone app. The microphone is taken away from other apps for the length of the call, and there is no interface to the other side's audio. This is a platform rule, not something a permission unlocks.
- **Android:** store apps have been blocked from call audio since Android 10.
- So the app itself is the phone. It places the call over the internet to a phone service, which connects it to the ordinary phone network. The other person sees a normal call from your number and needs no app.

## 3. User workflow

### Outgoing call
1. Open Note Taker, pick a contact or type a number, press Call.
2. The iPhone's normal call screen appears (the call shows in Recents, works with the lock screen, Bluetooth and CarPlay).
3. Captions appear as soon as the other side answers: **Me** and **Them**, always correctly attributed (section 5 explains why).
4. The translate button on each turn, "following" mode and Catch me up work as on the desktop.
5. On hang-up: notes and key points are written; the call is in History.

### Incoming call
Two ways, both supported:
- **Give out the app's number.** Calls to it ring the app directly.
- **Keep your own number.** You switch on call forwarding with your carrier so calls to your mobile number go to the app's number. The app rings with the caller's number shown. (Carrier forwarding is all-or-nothing or "when unanswered", depending on carrier; **to confirm** for your carrier.)

### What is deliberately different from a normal phone
- **Emergency calls (911) are never placed by the app.** Dialling 911 hands off to the built-in Phone app.
- **Telling the other person.** See section 8. An optional spoken notice at the start of the call ("This call is being transcribed").
- The call needs a data connection (Wi-Fi or mobile data). With a poor connection the call itself degrades, not only the captions.

## 4. Scope by phase

| Phase | Result | Depends on |
|---|---|---|
| **P0 Spike** | One outgoing call from an iPhone to a real number with live two-sided captions on screen. Measures caption delay, call quality, how the caller ID appears, and cost per minute | Accounts in section 9 |
| **P1 Outgoing** | Dialer, contacts, native call screen, live captions, per-turn translation, call saved to History | P0 |
| **P2 Incoming** | App number, call forwarding guide, ringing when the app is closed, missed calls | P1 |
| **P3 After the call** | Notes, key points, Catch me up, Explain, Ask, search, export; glossary and "Me" carried over | P1 |
| **P4 Android** | Same app on Android | P1 to P3 |
| **P5 App calls** | See section 10; likely limited | separate decision |

## 5. Technical design

```
iPhone app ──internet call──▶ Phone service ──phone network──▶ Other person
     ▲                             │
     │ captions, translations      │ copy of both audio tracks (live)
     │                             ▼
     └────────────────────── Note Taker backend ──▶ Speech service (captions)
                                   └──────────────▶ Claude (translation, notes)
```

### 5.1 Phone service: Twilio Programmable Voice
- Has iPhone and Android SDKs that plug into the native call screens (CallKit on iPhone, ConnectionService on Android), and a React Native SDK from Twilio itself.
- **Outgoing caller ID:** your own mobile number, after a one-time verification call **(to confirm that verified caller IDs still work for US mobile numbers and how carriers label such calls; some may show "Spam Likely")**.
- **Incoming:** a US number rented from Twilio.
- **Media Streams:** during a call Twilio sends a live copy of the audio to our backend over a WebSocket, as two separate tracks: what you say and what the other person says.
- Alternatives if the spike shows a problem: Telnyx, Vonage (same shape, behind one interface).

### 5.2 Speaker labels come for free
The two tracks are separate, so "Me" and "Them" are known without the speaker-guessing that failed on similar voices in meetings. This maps directly onto the existing stream protocol: channel 0 = me, channel 1 = them. Speaker separation within "Them" (a conference call) still relies on the speech service.

### 5.3 Captions
- Phone audio is narrow (8 kHz). Deepgram accepts it directly and has phone-call models **(to confirm which model is best for 8 kHz)**. Expect somewhat lower accuracy than on meetings.
- The backend runs the existing `SttProvider` adapters and `TranscriptAssembler` unchanged and pushes the same caption events to the phone over a WebSocket.

### 5.4 Backend (new, required)
The phone cannot hold the phone-service credentials or receive the audio copy, so a small server is needed. It is the first piece of the M5 backend.
- Node and TypeScript, reusing the desktop's main-process modules: STT adapters, assembler, translation, insights, notes, prompts.
- Endpoints: call tokens for the app; Twilio webhooks (what to do with an outgoing or incoming call); the audio WebSocket; the caption WebSocket to the phone.
- Storage: same schema as the desktop store (SQLite to start), so History can later be shared between phone and Mac.
- Hosting: one small always-on instance near the US (Fly.io, Render or similar).
- Access: a single user to begin with, one device token; real sign-in arrives with M5.

### 5.5 Claude on the phone
Decision (user, 2026-12-08): **the user's Claude subscription for the personal phase; API key kept as the option for productization**, the same arrangement as on the desktop.

- The desktop uses the subscription through a bundled Claude Code program. iOS cannot run such a program, so the phone app never talks to Claude itself. The backend does.
- **Personal phase:** the backend runs on a small cloud server where Claude Code is signed in as the user, once, with a long-lived token from `claude setup-token` (a step only the user can do). It uses the existing `claude-subscription` backend of `LlmClient`.
- **Product phase:** the existing `anthropic-api` backend with an API key. A subscription covers its owner's use only, so other users' translation cannot run on it.
- Switching is the existing `llmBackend` setting; translation, key points and notes are the same code either way.
- Call and caption handling does not depend on Claude: if the subscription is unavailable or at its limit, calls and captions continue, and translation and notes say why they are unavailable.
- Subscription use by calls counts against the same allowance as the user's other Claude use.
- Fallback if signing in on a server proves impractical in P0: run only the Claude part on the user's Mac (works while the Mac is on).

### 5.6 The app: React Native
- One codebase for iPhone and Android, in TypeScript, so types, the caption state logic and much of the caption UI's behaviour carry over from the desktop renderer. Native Swift would give a slightly better iPhone app and a full rewrite for Android.
- Repository layout: move what both apps need into `packages/core` (shared types, assembler, prompts, language helpers); `apps/desktop` (existing), `apps/mobile` (new), `apps/backend` (new).
- Screen design follows the desktop rules: text is only added at the bottom, finalized text never moves, translation swaps in place, nothing covers the line being spoken.
- During a call the phone is usually at the ear, so captions matter most on **speaker, headphones or Bluetooth**. The call screen offers "Speaker + captions" in one tap.

### 5.7 Privacy
- Audio passes through Twilio, our backend and the speech service. It is not stored unless "keep raw audio" is on (off by default, as on desktop).
- Transcripts are stored on the backend and on the phone. Deleting a call deletes both.

## 6. Targets

| Measure | Target |
|---|---|
| Speech to caption on screen | under 1.5 s (desktop is about 1 s; the extra hop adds some) |
| Translate button to first translated text | under 1.5 s |
| Call set-up time | no more than 2 s slower than a normal call |
| Wrong speaker label (Me vs Them) | none |

## 7. Cost estimate (personal use)
All **to confirm** in P0; rough order only.
- Twilio number: about $1 per month. Calls: about 1 to 2 cents per minute, plus a fraction of a cent for the audio copy.
- Speech: Deepgram free credit, then under 1 cent per minute.
- Backend hosting: about $5 per month.
- Apple Developer Program: $99 per year (section 9).
- Roughly: a 30-minute call costs under $1.

## 8. Consent and legal
- US federal law and most states allow recording or transcribing a call when one participant (you) consents. About a dozen states, including California, Florida, Illinois, Pennsylvania and Washington, require **everyone's** consent. Which rule applies to an interstate call is not always clear. This is not legal advice.
- Design: a setting "Tell the other person", on by default, plays a short notice when the call connects. You can turn it off per call or altogether.
- The employer-policy question from the PRD applies here too for work calls.

## 9. What you need to set up (I cannot do these for you)
1. **Apple Developer Program** membership ($99 per year). Required for an app that receives calls, even on your own phone.
2. **Twilio account**, one US number, and verification of your mobile number as caller ID.
3. **Hosting account** for the backend.
4. **Sign in to Claude on the backend server** once (`claude setup-token`), see 5.5. An Anthropic API key is needed only at the product stage.
5. An iPhone to test on and a Mac with Xcode (you have the Mac).

## 10. Calls in other apps (WhatsApp, WeChat, Zoom): later, and limited
- On iPhone no app can hear another app's call. There is no workaround inside the phone.
- What is possible: Zoom and Teams calls can be joined by phone number from Note Taker (they have dial-in numbers), which makes them ordinary calls. WhatsApp and WeChat have no dial-in; the only route is speakerphone with the Mac app or a second device listening.
- Android is slightly more open for speakerphone capture but not for direct capture.

## 11. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Calls from the app are labelled "Spam Likely" or blocked | People do not answer | Measure in P0 with several carriers; register the number's caller name; fall back to the app's own number |
| Call forwarding for incoming calls is awkward on your carrier | Incoming calls miss the app | Guide per carrier; "give out the app number" always works |
| 8 kHz audio lowers caption accuracy | Worse captions than in meetings | Phone-call speech model; glossary; compare providers in P0 |
| Internet call quality on mobile data | Worse call than a normal call | Measure in P0; show connection quality; easy "call with Phone instead" |
| App Store review (call transcription, consent) | Delay at product stage | Not needed for personal use (TestFlight or direct install) |
| Backend becomes a single point of failure | No captions; calls should still connect | Calls are set up by Twilio independently of caption processing |

## 12. Work split (sessions)

| Session | Work |
|---|---|
| Core extraction | Move shared code into `packages/core`; desktop keeps passing its full suite |
| Backend | Twilio webhooks and tokens, audio WebSocket, captions pipeline, caption WebSocket, store |
| Mobile app | React Native app: dialer, call screen integration, caption view, translate, history |
| Tester | End-to-end checks with a simulated call (recorded two-track audio through the backend), then real calls |

P0 is done by one session before the split, because its findings can change sections 5.1, 5.3 and 7.

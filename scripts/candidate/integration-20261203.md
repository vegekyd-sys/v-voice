# Replaying the integration Candidate evaluation

Runtime evidence and synthetic audio live under the Candidate's private eval directory on V. The harness connects to the integration service on loopback port 29736 and obtains its Host header and access cookie from the Candidate's entry file. It has no production URL option.

1. On macOS, run the material generator with Python/Pillow, ffmpeg and the named system voices. Copy the generated directory to the Candidate's eval/material on V.
2. Put integration-eval.mjs under eval/runner/scripts/candidate and link eval/runner/lab and eval/runner/node_modules to the installed Candidate's corresponding directories.
3. From eval/runner, run node scripts/candidate/integration-eval.mjs seedrealtime health to check the status and App default-model routes and the entry's public HTTP reachability without placing a call.
4. With VOICE_TEST_ALLOW_PAID=1, run the harness with MODEL SUITE KBPS. The suite names are latency, language, vision, tools, stop, aside, proactive, redial, captions and smoke. The lookup suite can rerun just the clock and memory questions. Run latency on both models at 0 and 96 kbps, the other primary suites on both models at 0, and smoke on seeduplex and gpt-live-11. Run calls one at a time. The redial suite makes a second reservation during the same test. VOICE_TEST_RUN adds a suffix when rerunning.
5. Run integration-report.py with the Candidate directory as its argument. It collects numerical receipts scoped to the synthetic reservations into eval/integration-audit.json and eval/integration-metrics.json and writes the V-only listening page.

The offline prompt comparison takes two source trees and an output JSON path. Give both trees access to dependencies and run integration-stable-prompts.mjs MAIN_TREE INTEGRATION_TREE OUTPUT. It captures actual audio adapter inputs under fixed time and IDs with a synthetic tool catalog, without contacting a provider.

The Opus harness measures estimated playback using timestamps and decoded sample counts. It can check server behavior for a socket cut and reconnect, but iOS system recovery, a physical microphone, speaker acoustics and accent listening are separate device checks.

### Camera and microphone over one limited uplink

Generate invented hand poses, a moving clip, and speech with `app-camera-material.py`. Give `app-media-eval.mjs` the material path in `VOICE_TEST_CAMERA_DIR` and run with the App Opus mode at 64 or 96 kbit/s. Set `VOICE_TEST_CAMERA_MODE` to `main` for the mainline camera behavior, `previous` for the old still-frame planner, or `paced` for the new planner. Use a loopback Candidate, its own entry and cookie file, and a private destination for the output.

The harness forwards actual TCP data from both the App WebSocket and the JPEG POST through one bounded-rate uplink. The report covers at least three minutes of simultaneous camera and microphone traffic. When the Candidate confirms the proactive switch, it adds a sequence of five synthetic hand poses with two seconds per pose. Camera capture does not run outside the private evaluation. The server's `call.camera-frame` receipts identify the frame at HTTP receipt and when sent over the model's WebSocket, without retaining pixels. Keep the three phases' build IDs and use the same source material and link rates. Place one paid call at a time and wait for any real call to finish.

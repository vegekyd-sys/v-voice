#!/usr/bin/env bash
# One regression run on V (started by run.sh, as root through sudo): every scenario of the set at every echo gain,
# one synthetic App call at a time, into one Candidate; then the score. Paid calls to a Candidate only.
#
#   batch.sh <run dir> <runner dir> <material dir> <candidate> <port> <model> <scenarios,...> <echo gains,...> <kbps> <judge 0|1> [<test session sha256>]
#
# A scenario that may hand work to V's backend runs only into the named test session (gate.mjs); otherwise it is skipped.
set -uo pipefail
RUN=$1; RUNNER=$2; MAT=$3; C=$4; PORT=$5; MODEL=$6; SCENARIOS=$7; ECHOES=$8; KBPS=$9; JUDGE=${10}; TEST_SESSION=${11:-}
R=/var/lib/v-voice-candidates/$C
NODE=${VOICE_TEST_NODE:-/opt/node-v22.23.1/bin/node}
[[ $C =~ ^[a-z0-9-]{4,48}$ && -f $R/entry-link.private && -d $R/transcripts ]] || { echo "no such Candidate: $C"; exit 2; }
mkdir -p "$RUN"; chown openclaw:openclaw "$RUN"; chmod 700 "$RUN"
if [[ $SCENARIOS != rescore ]]; then
SRC=$(sudo -n -u openclaw cat "$R/release.json" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).sourceCommit))')
echo "run $(basename "$RUN") candidate $C commit ${SRC:0:8} model $MODEL scenarios $SCENARIOS echo $ECHOES kbps $KBPS"
"$NODE" -e 'const [run,c,commit,model,set,echo,kbps]=process.argv.slice(1);require("fs").writeFileSync(run+"/run.json",JSON.stringify({candidate:c,commit,model,scenarios:set.split(","),echo:echo.split(",").map(Number),kbps:Number(kbps),startedAt:new Date().toISOString()}))' \
  "$RUN" "$C" "$SRC" "$MODEL" "$SCENARIOS" "$ECHOES" "$KBPS"
fi
( while sleep 15; do echo "heartbeat $(date +%T)"; done ) & HB=$!
trap 'kill $HB 2>/dev/null' EXIT
cd "$RUNNER"
IFS=, read -ra SS <<<"$SCENARIOS"; IFS=, read -ra EE <<<"$ECHOES"
# `rescore` in place of the scenarios: no calls, only the score again (with this runner's score.mjs).
[[ $SCENARIOS == rescore ]] && SS=()
for S in "${SS[@]}"; do for E in "${EE[@]}"; do
  NAME="$S-e${E}"
  # A pause file (<regression root>/pause, e.g. while V's Gateway restarts): no new call until it is gone.
  while [[ -e ${RUNNER%/runners/*}/pause ]]; do echo "paused $(date +%T)"; sleep 30; done
  # Nobody else on the Candidate: wait up to 10 minutes for a person's call to end, else stop the run.
  for i in $(seq 1 20); do "$NODE" scripts/candidate/regression/live-calls.mjs "$R/transcripts" >/dev/null && break; echo "live call on $C, waiting"; sleep 30; done
  "$NODE" scripts/candidate/regression/live-calls.mjs "$R/transcripts" >/dev/null || { echo "stopped: a live call on $C"; break 2; }
  # Backend work (delegate_to_v, media jobs) lands in the Feishu session the Candidate maps to: only into a named test session.
  WHY=$(sudo -n -u openclaw "$NODE" scripts/candidate/regression/gate.mjs "$MAT/itineraries/$S.json" "$R/transcripts" "$TEST_SESSION" 2>&1)
  [[ $? == 0 ]] || { echo "skipped $NAME: ${WHY:-gate failed}"; continue; }
  for TRY in 1 2; do
  echo "call $NAME start $(date +%T)"
  sudo -n -u openclaw env VOICE_TEST_ECHO_GAIN="$E" VOICE_TEST_ALLOW_PAID=1 VOICE_TEST_ENTRY_FILE="$R/entry-link.private" \
    VOICE_TEST_COOKIE_FILE="$RUN/../$C.cookie.private" VOICE_TEST_AUDIO_DIR="$MAT/audio" VOICE_TEST_CAMERA_DIR="$MAT/camera" \
    VOICE_TEST_ITINERARY="$MAT/itineraries/$S.json" VOICE_TEST_CAMERA_MODE=previous VOICE_TEST_OUT="$RUN/$NAME.json" \
    VOICE_TEST_BASE="http://127.0.0.1:$PORT" "$NODE" scripts/candidate/app-media-eval.mjs "$MODEL" opus "$KBPS" 1 >"$RUN/$NAME.log" 2>&1
  echo "call $NAME exit $? $(date +%T)"
  sleep 5
  # Once more when the call never got going or the service failed under it (a Gateway restart): not for a call that ran
  # and went badly, which is a result.
  sudo -n -u openclaw "$NODE" -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));const l=r.log??[];
    process.exit(!l.some(e=>e.type==="ready")||l.some(e=>["dial.error","error"].includes(e.type))?1:0)' "$RUN/$NAME.json" 2>/dev/null && break
  [[ $TRY == 1 ]] && { echo "call $NAME retry (no call or a service error)"; mv "$RUN/$NAME.json" "$RUN/$NAME.failed.json" 2>/dev/null; sleep 30; }
  done
done; done
# Every call's result, not the attempts set aside for a retry.
mapfile -t CALLS < <(ls "$RUN"/*-e*.json | grep -v '\.failed\.json$')
[[ ${#CALLS[@]} -gt 0 ]] || { echo "no calls to score"; echo "batch done $(date +%T)"; exit 0; }
JUDGE_ARGS=(); [[ $JUDGE == 1 ]] && JUDGE_ARGS=(--judge-env "$R/environment.private.json")
sudo -n -u openclaw "$NODE" scripts/candidate/regression/score.mjs --transcripts "$R/transcripts" "${JUDGE_ARGS[@]}" --out "$RUN/score.json" "${CALLS[@]}" \
  && sudo -n -u openclaw "$NODE" scripts/candidate/regression/score.mjs --transcripts "$R/transcripts" --text --out "$RUN/said.private.json" "${CALLS[@]}"
"$NODE" scripts/candidate/regression/report.mjs "$RUN"
echo "batch done $(date +%T)"

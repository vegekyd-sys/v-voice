#!/usr/bin/env bash
# Voice regression run, one command, from a Mac with `ssh v`: synthetic App calls (scenarios.json) into one Candidate
# on V, scored from that Candidate's own audit log. Paid model calls, Candidates only (never production), one call at a
# time, each only after live-calls.mjs finds nobody on the Candidate. The batch runs detached on V and prints a
# heartbeat every 15 s; this script follows it, then fetches the numbers (score.json, run.json) and prints the tables.
#
#   scripts/candidate/regression/run.sh --candidate <name> --port <port>
#       [--set core|lessons|smoke|<scenario,...>] [--echo 0,0.05,0.1] [--kbps 96] [--no-judge] [--detach]
#       [--test-session <sessionKey>]
#   Development runs are SeedRealtime only (Tianyi, 12-06: SeedRealtime first, all four models at the final acceptance).
#   scripts/candidate/regression/run.sh --final-gate --candidate <name> --port <port> --baseline <name> --baseline-port <port>
#       [--models seedrealtime,gemini-4-live,seeduplex,gpt-live-11] [--set ...] [--echo ...]
#   Final acceptance before a release only: each of the four models on the Candidate and on a baseline Candidate running
#   the production commit (never production itself), one A/B table per model.
#   A scenario that may hand work to V's backend (task, image: delegate_to_v, media jobs) acts in the Feishu session the
#   Candidate maps to, which today is a real one (cards in the group, calendar entries). Such scenarios are skipped on V
#   unless --test-session names a session made for testing and the Candidate's latest call went to that session (gate.mjs).
#   scripts/candidate/regression/run.sh --report <local run dir>[+<local run dir>] [<local run dir>...]   (A/B table of finished runs)
#   scripts/candidate/regression/run.sh --candidate <name> --port <port> --model <model> --rescore <run name>   (score again, fetch)
#
# Local copies go to $VOICE_REGRESSION_DIR (default $TMPDIR/v-voice-regression): numbers only. V's words and the
# caller's stay on V (said.private.json in the run directory).
set -euo pipefail
# (All of it in a function, read whole before it runs: editing this file mid-run cannot break a run that follows a batch.)
main() {
HERE=$(cd "$(dirname "$0")/../../.." && pwd)
LOCAL=${VOICE_REGRESSION_DIR:-${TMPDIR:-/tmp}/v-voice-regression}
ROOT=/var/lib/v-voice-candidates/regression-suite
SET=core; ECHO=0,0.05,0.1; KBPS=96; JUDGE=1; DETACH=0; C=; PORT=; MODEL=seedrealtime; RESCORE=; TEST_SESSION=
FINAL=0; BASE=; BPORT=; MODELS=seedrealtime,gemini-4-live,seeduplex,gpt-live-11
if [[ ${1:-} == --report ]]; then shift; exec node "$HERE/scripts/candidate/regression/report.mjs" "$@"; fi
while (($#)); do case $1 in
  --candidate) C=$2; shift 2;; --port) PORT=$2; shift 2;; --model) MODEL=$2; shift 2;;
  --set) SET=$2; shift 2;; --echo) ECHO=$2; shift 2;; --kbps) KBPS=$2; shift 2;;
  --no-judge) JUDGE=0; shift;; --detach) DETACH=1; shift;; --rescore) RESCORE=$2; shift 2;;
  --test-session) TEST_SESSION=$(printf %s "$2" | shasum -a 256 | cut -c1-64); shift 2;;
  --test-session-hash) TEST_SESSION=$2; shift 2;;
  --final-gate) FINAL=1; shift;; --baseline) BASE=$2; shift 2;; --baseline-port) BPORT=$2; shift 2;; --models) MODELS=$2; shift 2;;
  *) echo "unknown argument $1" >&2; exit 2;; esac; done
[[ $C =~ ^[a-z0-9-]{4,48}$ && $PORT =~ ^29[0-9]{3}$ && $MODEL =~ ^[a-z0-9.-]{2,40}$ && $ECHO =~ ^[0-9.,]+$ && $KBPS =~ ^[0-9]+$ ]] \
  || { sed -n 2,21p "$0"; exit 2; }
[[ -z $TEST_SESSION || $TEST_SESSION =~ ^[0-9a-f]{64}$ ]] || { echo "bad test session"; exit 2; }
if ((FINAL)); then
  # Final acceptance: per model, the Candidate and the baseline side by side (two Candidates, one batch each, in parallel).
  [[ $BASE =~ ^[a-z0-9-]{4,48}$ && $BPORT =~ ^29[0-9]{3}$ && $BASE != "$C" && $MODELS =~ ^[a-z0-9.,-]+$ ]] \
    || { echo "--final-gate needs --baseline <Candidate on the production commit> --baseline-port <port>, not the Candidate itself"; exit 2; }
  OUT=$(mktemp -d); PAIRS=()
  for M in ${MODELS//,/ }; do
    echo "== final gate: $M on $C and on $BASE ($(date +%T))"
    COMMON=(--model "$M" --set "$SET" --echo "$ECHO" --kbps "$KBPS" ${TEST_SESSION:+--test-session-hash "$TEST_SESSION"}); ((JUDGE)) || COMMON+=(--no-judge)
    REGRESSION_FINAL_GATE=1 "$0" --candidate "$C" --port "$PORT" "${COMMON[@]}" >"$OUT/$M.a" 2>&1 & A=$!
    sleep 15
    REGRESSION_FINAL_GATE=1 "$0" --candidate "$BASE" --port "$BPORT" "${COMMON[@]}" >"$OUT/$M.b" 2>&1 & B=$!
    wait $A || echo "$M on $C: run failed ($OUT/$M.a)"; wait $B || echo "$M on $BASE: run failed ($OUT/$M.b)"
    a=$(sed -n 's/^numbers: \([^ ]*\).*/\1/p' "$OUT/$M.a"); b=$(sed -n 's/^numbers: \([^ ]*\).*/\1/p' "$OUT/$M.b")
    [[ -n $a && -n $b ]] && PAIRS+=("$a $b") || echo "$M: no numbers from one side; see $OUT"
  done
  for p in "${PAIRS[@]}"; do node "$HERE/scripts/candidate/regression/report.mjs" $p | sed -n '/^### A\/B（全部/,/^### A\/B 回声/p' | sed '$d'; done
  echo "final gate done; each run's own tables: $0 --report <run dir> <run dir> (run dirs above in $OUT)"
  exit 0
fi
# Development runs: SeedRealtime only. Other models are compared in --final-gate (or rescored: no calls).
[[ $MODEL == seedrealtime || -n $RESCORE || ${REGRESSION_FINAL_GATE:-} == 1 ]] \
  || { echo "development runs are SeedRealtime only; $MODEL runs in --final-gate (with the other three, against the baseline)"; exit 2; }
[[ -z $RESCORE || $RESCORE =~ ^[0-9]{8}-[0-9]{6}-[a-z0-9-]+$ ]] || { echo "bad run name"; exit 2; }
SCENARIOS=$(node -e 'const s=require(process.argv[1]);const want=process.argv[2];const list=s.sets[want]??want.split(",");
  for(const n of list)if(!s.scenarios[n])throw Error("unknown scenario "+n);console.log(list.join(","))' "$HERE/scripts/candidate/regression/scenarios.json" "$SET")

# Material: made here (macOS say + ffmpeg), once per version of scenarios.json.
SHA=$(shasum -a 256 "$HERE/scripts/candidate/regression/scenarios.json" | cut -c1-12)
MAT=$LOCAL/material-$SHA
# (Built aside and moved into place: two runs started together must not write the same files.)
if [[ ! -f $MAT/material.json ]]; then
  node "$HERE/scripts/candidate/regression/make-material.mjs" "$MAT.$$" >/dev/null
  if [[ -e $MAT ]]; then rm -rf "$MAT.$$"; else mv "$MAT.$$" "$MAT"; fi; [[ -f $MAT/material.json ]] || { echo "material not made"; exit 1; }
fi
# The runner: this checkout's lab/ and scripts/ (tracked and new files), once per content.
FILES=$(cd "$HERE" && git ls-files -co --exclude-standard -- lab scripts package.json)
RH=$(cd "$HERE" && echo "$FILES" | tr '\n' '\0' | xargs -0 shasum -a 256 | shasum -a 256 | cut -c1-12)
ssh v "sudo -n test -f $ROOT/runners/$RH/package.json" 2>/dev/null || {
  echo "sync runner $RH"
  (cd "$HERE" && echo "$FILES" | tr '\n' '\0' | COPYFILE_DISABLE=1 tar --null -T - -czf -) | ssh v "sudo -n bash -c 'set -e; mkdir -p $ROOT/runners/$RH.part$$; tar -xzf - -C $ROOT/runners/$RH.part$$; \
    ln -sfn /var/lib/v-voice-candidates/$C/voice/node_modules $ROOT/runners/$RH.part$$/node_modules; mv -T $ROOT/runners/$RH.part$$ $ROOT/runners/$RH 2>/dev/null || rm -rf $ROOT/runners/$RH.part$$; chown -R openclaw:openclaw $ROOT'"; }
ssh v "sudo -n test -f $ROOT/material/$SHA/material.json" 2>/dev/null || {
  echo "sync material $SHA"
  COPYFILE_DISABLE=1 tar -C "$MAT" -czf - . | ssh v "sudo -n bash -c 'set -e; mkdir -p $ROOT/material/$SHA.part$$; tar -xzf - -C $ROOT/material/$SHA.part$$; mv -T $ROOT/material/$SHA.part$$ $ROOT/material/$SHA 2>/dev/null || rm -rf $ROOT/material/$SHA.part$$; chown -R openclaw:openclaw $ROOT'"; }

NAME=$(date +%Y%m%d-%H%M%S)-$C-$MODEL
[[ -n $RESCORE ]] && { NAME=$RESCORE; SCENARIOS=rescore; }
RUN=$ROOT/runs/$NAME
if [[ -n $RESCORE ]]; then
  ssh v "sudo -n bash -c 'test -d $RUN && bash $ROOT/runners/$RH/scripts/candidate/regression/batch.sh $RUN $ROOT/runners/$RH $ROOT/material/$SHA $C $PORT $MODEL rescore $ECHO $KBPS $JUDGE $TEST_SESSION >>$RUN.log 2>&1'" || { echo "rescore failed"; exit 1; }
else
ssh v "sudo -n bash -c 'mkdir -p $ROOT/runs && chown openclaw:openclaw $ROOT/runs && chmod 700 $ROOT/runs; \
  setsid nohup bash $ROOT/runners/$RH/scripts/candidate/regression/batch.sh $RUN $ROOT/runners/$RH $ROOT/material/$SHA $C $PORT $MODEL $SCENARIOS $ECHO $KBPS $JUDGE $TEST_SESSION >>$RUN.log 2>&1 </dev/null &'"
echo "started $NAME on V ($ROOT/runs/$NAME.log)"
((DETACH)) && exit 0

seen=0
until ssh v "sudo -n grep -q '^batch done' $RUN.log" 2>/dev/null; do
  sleep 30
  lines=$(ssh v "sudo -n cat $RUN.log" 2>/dev/null || true)
  # Progress lines as they come, and the latest heartbeat.
  progress=$(echo "$lines" | grep -E '^(run|call|live call|stopped|skipped|no calls)' || true)
  echo "$progress" | tail -n +$((seen + 1)) | grep . || true
  seen=$(echo "$progress" | grep -c . || true)
  echo "$lines" | grep '^heartbeat' | tail -1
  grep -q '^stopped:' <<<"$lines" && break
done
fi
ssh v "sudo -n test -f $RUN/score.json" || { ssh v "sudo -n grep -E '^(skipped|no calls|stopped)' $RUN.log" || true; echo "no calls scored in $NAME"; exit 0; }
mkdir -p "$LOCAL/runs/$NAME"
for f in run.json score.json; do ssh v "sudo -n cat $RUN/$f" >"$LOCAL/runs/$NAME/$f"; done
node "$HERE/scripts/candidate/regression/report.mjs" "$LOCAL/runs/$NAME"
echo "numbers: $LOCAL/runs/$NAME   compare: $0 --report <run dir> <run dir>"
}
main "$@"

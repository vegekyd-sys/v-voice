#include <TargetConditionals.h>
#if TARGET_OS_SIMULATOR
#include "poki_codex_voice.h"
// ChatGPT subscription login is device-only in this candidate.
bool poki_codex_start(const char *home, PokiCodexEvent event) { return false; }
bool poki_codex_send(const char *message) { return false; }
#endif

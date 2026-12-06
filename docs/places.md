# Places: maps and recommendations as a kind of explanation

When a caller asks where to eat, stay or have a coffee, V looks up real places, puts a sketched map and a strip of
cards on the screen, and says a short recommendation written for those cards. A question about one card ("第二个怎么样")
is answered from the cards' facts; asking for another batch ("近一点的", "便宜点") is a new call of the same tool with the
new wish, and the writer is told what is on the screen.

Phase 1 (this document) is off by default: the service offers it only with `VOICE_PLACES=1`, to models with the
`places` trait: every model V keeps up to date (SeedRealtime, Gemini 4 Live, SeedDuplex, GPT Live 1.1; Tianyi 12-06,
one change for every model). Grok is not kept up and is not offered it. Function-tool models call the tool and get its
routing in their instructions. GPT Live 1.1 has no function tools: the tool is described to it as one of the things it
can hand over, its router is offered `recommend_places` with the same routing in its notes, and the script comes back
to be read as written (`script: true`, as a lesson is).

## Flow

1. **Tool.** `recommend_places` (`lab/realtime-direct-tools/places.mjs`): `want` (the caller's wish in their words),
   `query` (an English map search word the model chooses), `near` (`here`, or a place the caller named). The model
   decides all three; the service has no keyword lists.
2. **Where.** `here` asks the phone for its position once, for this call only (`s.location`, the App's native
   location or the browser's). A named place is looked up instead, and the phone is not asked.
3. **Lookup.** `createPlaceLookup` (`lab/realtime-direct-tools/amap.mjs`): in mainland China Amap (高德 Web service
   v5, `VOICE_AMAP_KEY`): Chinese names, rating, average spend, today's hours, phone, photos, in GCJ-02 (the phone's
   WGS84 position is converted first). Abroad, or for a place Amap does not know, or when Amap fails: Brave local
   results (`createPlaceSearch`). A place named again without its city is looked for in the city the call was last
   about. Distances are measured from the caller or the named place; far-off branches are dropped.
4. **Writer.** `createPlaceRecommender` (`lab/gpt-live-h5/board-places.mjs`), on the lesson writer's model. It gets
   the numbered facts (no coordinates), the wish, what is already on screen and the last script, and returns a title,
   a 3–7 sentence script and its picks (number, a short reason, and a cue copied from the script). It may pick none
   and say so. Facts on the cards come from the lookup only; the writer adds the reason.
5. **Page.** A new lesson page (`director.page`) with one `places` block: a map, and under it every card at once
   (one under another on a phone, side by side where there is room; a sideways strip hid the cards before the one V
   was on). Cards stay in pencil until V says their cue, then ink in; the map's pin for the card being spoken is
   enlarged with the place's name over it and a dashed line from the caller. Amap's places are drawn on Amap's own
   map (JS API 2.0, `AmapPlaces` in `ui/board.jsx`), which the caller can drag and zoom; elsewhere, or when that map
   does not load in 8 s, a sketch drawn from the coordinates.
6. **Voice.** V says the script (`completeBackgroundTool` with `spokenText`). The model also gets the cards' facts
   numbered as on screen, so it can answer "when does the second one close" directly and does not invent.
7. **Nothing found / failure.** The writer says so, or the call is cancelled and the model is told to say nothing was
   found and not to invent names.

Booking, queueing or detailed reviews go to `delegate_to_v` with the place's name and address (routing text in
`places-call.mjs`).

## Bandwidth and privacy

- Amap's map is loaded by the phone straight from Amap (in China, near the caller): its script and tiles never pass
  through V or the Shanghai machine. It needs a browser key (`VOICE_AMAP_JS_KEY`) and its security code
  (`VOICE_AMAP_JS_CODE`), which go to the page in the places block: Amap makes these keys to be in a page and lets them
  be limited to the pages' domains (Tianyi chose this, 12-07). The Web service key the lookup uses never does.
- Elsewhere the map is a sketch drawn in SVG from a few coordinates, with no tiles. The block is a few KB, and only the picked
  cards' thumbnails are fetched, through the existing board picture path (`photos.pin`). Nothing rides the audio.
- The call's record keeps whether the position was known, how many places were found and how long it took — never
  coordinates. The writer gets distances, not coordinates. The page block carries the caller's position only for
  their own map.
- Writer records for unidentified, public or actor-scoped callers are redacted, as lessons are.

## Amap from the Shanghai machine

V is in Singapore. In the evening the way into China loses a fifth or more of its packets (12-06 23:37: 16–34% of
pings, a quarter of a tunnel's bytes sent twice) and each loss costs a 0.3 s wait, so an Amap lookup from V took
2.4–6.5 s and sometimes timed out. The Shanghai machine reaches Amap in 25 ms, so the whole lookup runs there
(`amap-relay.mjs`) and V asks for it once:

- Shanghai machine: `v-voice-amap-relay.service` runs `amap-relay-server.mjs` on its loopback (26497) as its own
  no-login user, from `/opt/v-voice-amap-relay/<commit>` (only `amap.mjs`, `places.mjs` and the relay). It keeps no
  key (V sends it with each request, inside the tunnel) and logs no request or answer.
- V: `voice-amap-tunnel@26496` and `@26498`, two kept-open SSH tunnels as their own no-login user, with a key the
  Shanghai machine accepts only for forwarding to that one port (no shell, no other forward).
- The service: `VOICE_AMAP_RELAY=http://127.0.0.1:26496,http://127.0.0.1:26498` asks both tunnels at once and
  takes the first answer (the machine looks each request up once); with no answer in 4 s Amap is asked from V.
- Measured from V (12-06 23:50, eight places in a row, twice): through the machine 0.27–0.74 s per lookup, every
  one answered; from V directly 2.4–6.5 s with three timeouts in sixteen.
- A personal Amap key allows a few requests a second; one refused for that is asked again 0.4 s later.
- Answers are a few KB compressed: nothing that competes with the speakers' voice on the machine's uplink.

## Buttons

`place-links.mjs`: 导航 opens Amap in mainland China (in the lookup's datum: GCJ-02 from Amap, WGS84 from Brave), Apple Maps on an iPhone elsewhere, Google Maps
otherwise; walking when within 1.5 km, else public transport. 电话 is a `tel:` link on the web only — the App's web view
opens only http(s) links until a native release adds `tel:`.

## Later phases

- Routes and travel time (Amap direction API), hotels' own card fields, Google Places where enabled.
- 电话 and 存到飞书 in the App (native release), travel time and weather on the cards.
- Preference memory (server-side, private), trip cards, and handing a chosen place to the backend V to book.

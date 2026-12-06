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
3. **Lookup.** Brave local results (`createPlaceSearch`): name, coordinates, rating and its source, price range,
   today's hours read in the place's own time zone, phone, address, thumbnail. Distances are measured from the caller
   or the named place; far-off branches are dropped.
4. **Writer.** `createPlaceRecommender` (`lab/gpt-live-h5/board-places.mjs`), on the lesson writer's model. It gets
   the numbered facts (no coordinates), the wish, what is already on screen and the last script, and returns a title,
   a 3–7 sentence script and its picks (number, a short reason, and a cue copied from the script). It may pick none
   and say so. Facts on the cards come from the lookup only; the writer adds the reason.
5. **Page.** A new lesson page (`director.page`) with one `places` block. Cards stay in pencil until V says their
   cue, then ink in and the strip scrolls to them; the map's pin for the card being spoken is enlarged with a dashed
   line from the caller.
6. **Voice.** V says the script (`completeBackgroundTool` with `spokenText`). The model also gets the cards' facts
   numbered as on screen, so it can answer "when does the second one close" directly and does not invent.
7. **Nothing found / failure.** The writer says so, or the call is cancelled and the model is told to say nothing was
   found and not to invent names.

Booking, queueing or detailed reviews go to `delegate_to_v` with the place's name and address (routing text in
`places-call.mjs`).

## Bandwidth and privacy

- The map is a sketch drawn in SVG from a few coordinates, with no tiles. The block is a few KB, and only the picked
  cards' thumbnails are fetched, through the existing board picture path (`photos.pin`). Nothing rides the audio.
- The call's record keeps whether the position was known, how many places were found and how long it took — never
  coordinates. The writer gets distances, not coordinates. The page block carries the caller's position only for
  their own map.
- Writer records for unidentified, public or actor-scoped callers are redacted, as lessons are.

## Buttons

`place-links.mjs`: 导航 opens Amap in mainland China (WGS84 links), Apple Maps on an iPhone elsewhere, Google Maps
otherwise; walking when within 1.5 km, else public transport. 电话 is a `tel:` link on the web only — the App's web view
opens only http(s) links until a native release adds `tel:`.

## Later phases

- Amap POI search for China (needs a key; GCJ-02 → WGS84), Google Places where enabled.
- 电话 and 存到飞书 in the App (native release), travel time and weather on the cards.
- Preference memory (server-side, private), trip cards, and handing a chosen place to the backend V to book.

# Places: maps and recommendations as a kind of explanation

When a caller asks where to eat, stay or have a coffee, V looks up real places, puts a map and a strip of
cards on the screen, and says a short recommendation written for those cards. A question about one card ("第二个怎么样")
is answered from the cards' facts; asking for another batch ("近一点的", "便宜点") is a new call of the same tool with the
new wish, and the writer is told what is on the screen.

Phase 1 (this document) is off by default: the service offers it only with `VOICE_PLACES=1` (on in production since
`voice-places.20261208.1`, in `/etc/openclaw-voice-places.env` with the Amap browser key and code), to models with the
`places` trait: every model V keeps up to date (SeedRealtime, Gemini 4 Live, SeedDuplex, GPT Live 1.1; Tianyi 12-06,
one change for every model). Grok is not kept up and is not offered it. Function-tool models call the tool and get its
routing in their instructions. GPT Live 1.1 has no function tools: the tool is described to it as one of the things it
can hand over, its router is offered `recommend_places` with the same routing in its notes, and the script comes back
to be read as written (`script: true`, as a lesson is).

**Said like a lesson, with the lesson's guards** (Tianyi 12-07: no second path). The script goes through the same
hand-over as a lesson (`completeBackgroundTool`, V finishing its line first) and the same floor judge while it plays.
Cut off, "接着说"/"断了" with the tool asked again says the rest of the same script (`resumeCut` in `session.mjs`,
for `explain_on_board` and `recommend_places` alike), nothing looked up or written again. Where the judge stopped
it, the service keeps the rest itself (`keepCutRest`): SeedRealtime on SeedDuplex's adapter (since 12-06) and the
other models kept none, so a lesson cut there was written anew. "继续说" said over a script
that is still playing, with nothing else asked, lets it play on without asking the judge (call 5812e45d: V's echo
plus "你继续说呀" was judged said to V, the places script stopped, and the model summed it up in its own words).

**Search first, map when it helps** (Tianyi 12-08, production call d1b04a4d). The map tool finds places by a kind
of place around a point (the map provider's keyword search) and knows names, distance, rating, hours and phone, nothing of what
is on there now. "明天去哪玩" sent straight to it came back empty twice: the model wrote the wish as the search word
("逛逛", "人少的地方" and "明天去哪玩" find no place around 新天地; "轻松逛" finds three unrelated shops 7–13 km off;
"景点", "公园", "美术馆" find twelve). The tools now say what each knows, and the model chooses: a question that wants
what is on, what is worth it or what people say goes to `web_search` first and is talked through, without a map
when that answers it; a kind of place, or a place already settled that the caller wants to see on a map, goes to
`recommend_places`; the way there to `show_route`. No keyword lists in the service: the routing line
(`PLACES_ROUTING`), the tool's description and `query`'s description are all the models get (the GPT Live router
gets the same through its notes and the tool list). Wishes such as "好玩、人少、适合逛" go in `want`, not `query`.
**The web beside the map** (12-09). Wording alone did not keep SeedRealtime off the map for 「去哪玩，就在新天地附近」
(every eval run: a place named reads as "a place to look at", and the wish went in as 「休闲去处」「附近好去处」). So the
service asks the web too, with the call's own `web_search` (only when the call has it), as a lesson does. The search
goes out with the map lookup, not after it: for a named place by the place and the caller's wish (`want`); near the
caller by the city the call was last about (with no city yet, after the map has named it, and only when it found
little). Only a thin lookup (fewer than three places within 3 km) gives the writer the web: it waits for the search
up to 3 s (production `web_search`: p50 1.3 s, p90 2.2 s; in the 12-09 calls 0.5–0.7 s, beside a 0.4–0.9 s map). When
the map found plenty, it answers alone and nothing waits: with both, the writer added the web's shops beside the
map's picks (no card, open or not unknown) in 2 of 5 runs even when told not to. The text is cut to 3,000 characters (`places.research` in the record, with `places.lookup` and `places.empty`: counts and times only). The writer gets it as `reference`: when `found` has what was asked, it picks from
there as before; when it has nothing that fits (empty, or only what the search word happened to match), it
recommends two or three places or what is on from the reference, with no cards, and offers the map or a route next.
An empty lookup with a reference goes to the writer on every model; the note to choose again is only for an empty
lookup with nothing from the web. Synthetic SeedRealtime calls on Candidates (12-09, 1005 group, the release base 724cef1e beside this change):
「去哪玩 → 新天地附近」 got places and what is on from the web in 3 of 3 (the base said 「没查到，要不我上网查」
once and recommended a 傣家菜 restaurant and 豫园 once); 火锅, 咖啡 and the route kept the map, cards and route.

When the map still comes back empty for the word (the lookup worked, at the caller or a named place), it is said
by whoever can act on it (`places.empty` in the record, with `retell`). A model that acts on a note from the service
(`typedTurns`: Gemini 4 Live, GPT Live 1.1) gets no script: the hand-over is cancelled and it is told the map found
nothing for that word and finds kinds of places only, and chooses again itself (`web_search`, the map with a kind,
or a question). SeedRealtime and SeedDuplex answer speech only (a text item is history, never answered: the eval
showed V silent after 「好，我去看看」), so the writer says it, given the search word (`query`): it says the map has no
such place and offers to search what is on, or asks for a kind; the caller's answer is the next turn. The writer
also still answers where the map could not look (no position, an unknown place). SeedRealtime routing eval (`scripts/candidate/places-routing-cases.json`, `ROUTING_MODEL=seedrealtime`,
every tool a stand-in): main sent 「去哪玩」 and 「周末带孩子去哪玩」 to the map in 4 of 4 runs.

## Flow

1. **Tool.** `recommend_places` (`lab/realtime-direct-tools/places.mjs`): `want` (the caller's wish in their words,
   with what a search found when there was one), `query` (a kind of place, or one place's name, that the model
   chooses), `near` (`here`, or a place the caller named). The model
   decides all three; the service has no keyword lists. Distances from a place the caller named are said as from
   it ("离浦东新区 710 米"), never as from the caller (12-08: a walk from the middle of 浦东 was heard as from home).
2. **Where.** `here` asks the phone for its position once, for this call only (`s.location`, the App's native
   location or the browser's). A named place is looked up instead, and the phone is not asked.
3. **Lookup.** `createPlaceLookup` in `lab/realtime-direct-tools/place-lookup.mjs` asks the same `v_map` as text V.
   The service calls `tools.invoke` on the caller's own Gateway with `details: true`. Only the direct caller can
   set `at` (the device fix in WGS84). The node selects a provider using the fix, named destination or saved ID.
   `output.details.structuredContent` carries Amap in GCJ-02 on the mainland and Google Places in WGS84 elsewhere.
   Names, prices, rating counts, phones, hours, the UTC offset and public Google place IDs come from the lookup.
   The writer sees distances and local time. The existing Brave fallback handles a failed lookup or an unknown anchor.
   A bare place name can use the last city in this call (`region`).
4. **Writer.** `createPlaceRecommender` (`lab/gpt-live-h5/board-places.mjs`), on the lesson writer's model. It gets
   the numbered facts (no coordinates), the wish, what is already on screen and the last script, and returns a title,
   a 3–7 sentence script and its picks (number, a short reason, and a cue copied from the script). It may pick none
   and say so. Facts on the cards come from the lookup only; the writer adds the reason.
5. **Page.** A new lesson page (`director.page`) with two blocks: a `map` and the `places` cards under it (see "Map
   and cards"). Cards stay in pencil until V says their cue, then ink in, and the card V names slides to the middle
   of the strip. The map's pin for the card that is on is enlarged with the place's name over it and the real way
   there drawn. Amap's places are drawn on Amap's own map (JS API 2.0, `AmapPlaces` in `ui/board.jsx`), which the
   caller can drag and zoom. Google results use an authenticated Google Maps Static image, selectable numbered pins
   and one closer view per place. If the image fails, the Google Maps detail and directions links remain usable.
   A sketch remains available for Brave and when Amap fails to load.
6. **Voice.** V says the script (`completeBackgroundTool` with `spokenText`). The model also gets the cards' facts
   numbered as on screen, so it can answer "when does the second one close" directly and does not invent.
7. **Nothing found / failure.** The writer says so, or the call is cancelled and the model is told to say nothing was
   found and not to invent names.

8. **The way there** (`show_route`, 12-08). "怎么去、多远、要多久、导航" is the model's `show_route` (`to`; `from` only
   when the caller names a start; `mode` only when they say how). The service asks V's map tool for the route
   (`action: route`; from the caller it sends the phone's position as `at`; a place on the screen goes by its id,
   `createPlaceShelf().idOf`). The way goes on a page of its own: a `map` block from the start to the end with the
   route's line drawn (`route`: mode, metres, seconds, `[lng, lat]` points, the matching provider's navigation link), and
   how long and how far under it. A Google `linkOnly` result, e.g. when transit is unavailable, shows the right
   directions link without a path, duration or distance. A suggested drive can keep a separate transit link. When the caller did not say how they go and the map tool's way is public transport
   (beyond a walk), the drive is asked at the same time and its time and distance go under the map and to the model
   beside it, not drawn (Tianyi 12-08: 远的只有公共交通). The model gets the facts (mode, distance, time, the first steps) as an ordinary
   tool result and says them in its own words: not a script, which SeedRealtime stops on echo (12-07). No position,
   an unknown place or a failure comes back as an error the model says. Same tool and path for every model; GPT Live
   1.1's router is offered it from the call's own tools. Measured 12-08 from V: 0.18–0.97 s through the Shanghai
   machine.

Booking, queueing or detailed reviews go to `delegate_to_v` with the place's name and address (routing text in
`places-call.mjs`).

## Map and cards

The map and the cards are two blocks (Tianyi 12-07: a standard set of pieces V puts together, not one fixed
picture). Either may be on a page alone or beside other blocks (a comparison, a note).

- `places`: a card for each place, in a strip swiped sideways; the next card's edge shows, dots under it say where
  you are. The card V names slides to the middle, unless the caller has touched the strip in the last moment. The
  slide is animated by the page itself, not by `scrollTo`'s smooth scroll, which WebKit drops when the board scrolls
  up or down at the same moment (12-08: in the App the named card lit up off the screen). The
  card that is on is the one in the middle, the others faded (no frame round it); a card whose picture is not found
  has none, its number by the name (12-07 on a phone: a blank square and a thick frame crowded the card).
- The map is fitted again whenever its size changes, until the caller moves it: made before the board had its size,
  it was fitted to nothing and the pins and the dot were off it (12-07, on a phone).
- `map`: a pin for each spot and the dot for the caller (or the place they named). A spot with the same id as a card on
  the page is that card's: it is lit when the card is on. A spot without a card follows V's words itself.
- **On** is the card or pin the caller last tapped or swiped to, for 8 s, else the one V is talking about. A card the
  caller picks is in ink even before V names it.
- **The way there:** when a place is on and the caller's position (or the named place) is known, the phone asks
  Amap's JS API for the route itself (on foot up to 3 km, else by car; nothing through V or the Shanghai machine,
  about 0.1–0.3 s in Shanghai) and draws it, running out from the dot over half a second. Under the map: how long,
  how far, and 导航 to Amap's App. A dashed straight line until the route comes, or if it cannot.
- **V's own pages:** every place looked up in a call is kept for the call with a short id (L1, L2…;
  `createPlaceShelf` in `board-places.mjs`). The illustrator's request lists the newest twelve (`places`: id, name,
  distance), and `PLACE_NOTES` tells it how to put them up: `{"t":"map","of":["L1","L3"]}`,
  `{"t":"places","of":[{"id":"L1","d":"…"}]}`. The director makes the blocks from the lookup by id
  (`placeShelf.expand`) before anything is drawn; a map or cards a model wrote with its own coordinates or facts
  are dropped. The recommendation's own cards and pins use the same ids.

## In the App

The App's page runs under a content security policy (`ios/scripts/sync-h5-shell.mjs`). Amap's JS map needs scripts
from `*.amap.com` that evaluate code (`'unsafe-eval'`) and start workers from blobs, and data from `*.amap.com` and
`*.autonavi.com`; with the old policy the App drew only the sketch (12-08, the first production call). Inline scripts
and frames stay closed (`tests/ios-web-release.test.mjs`). The shell comes from the server, so this needs no App build.

## Bandwidth and privacy

- Amap's map is loaded by the phone straight from Amap (in China, near the caller): its script and tiles never pass
  through V or the Shanghai machine. It needs a browser key (`VOICE_AMAP_JS_KEY`) and its security code
  (`VOICE_AMAP_JS_CODE`), which go to the page in the places block: Amap makes these keys to be in a page and lets them
  be limited to the pages' domains (Tianyi chose this, 12-07). The Web service key the lookup uses never does.
- `board-google-map.mjs` reads a mode-0600 service key in `~/.openclaw/secrets/google-maps-server-key`
  (override the path with `VOICE_GOOGLE_MAPS_KEY_FILE`). Restrict it to the server egress IPs and the Places,
  Routes and Maps Static APIs used by V. The browser and iOS bridge can request only a `gmap:` reference
  already on the active call's board. Graphics are served with no-store and kept out of the photo shelf and
  replay. A replay keeps the public ID so the user can open the live Google Maps detail. No new iOS capability
  or browser credential is needed. The existing Amap key stays on GCJ-02 blocks only.
- The call's record keeps whether the position was known, how many places were found and how long it took — never
  coordinates. The writer gets distances, not coordinates. The page block carries the caller's position only for
  their own map.
- Writer records for unidentified, public or actor-scoped callers are redacted, as lessons are.

## Amap from the Shanghai machine

V is in Singapore and the way into China loses packets in the evening, so an Amap lookup from V took 2.4–6.5 s
(12-06). The map tool asks Amap from the Shanghai machine through two kept-open tunnels and from V only when neither
answers in 4 s (`apps/v-map/README.md` in v-openclaw-platform: the relay, its key handling and its rules). Since
12-08 the voice service has no Amap code or key of its own: it asks `v_map`, which answered in 0.33–0.64 s through
the Shanghai machine (12-08, three lookups from V).

## Buttons

`place-links.mjs` opens Amap for mainland Amap results. Overseas the same Google Maps universal links work
on iPhone and the web. 地点详情 carries `query_place_id` and 导航 uses `destination_place_id`. A named origin can
have a place ID too. From here, Google Maps gets the phone's position when opened. The link omits the fix. 电话 is a `tel:` link to the place's (first) number,
shown only when there is one. The call leads (Tianyi 12-08: the card's action is the call, not the way; design D of
five): the card ends in a foot under a dashed line, the call a blush pill with only its icon on the right, 导航 a small
grey link on the left. Each card is as tall as its own words (stretched to the tallest, short cards had a band of
white). The App opens `tel:` and any other
outside link since build 61 (`H5WebHost.outside`); build 60 and earlier drop it.

## Later phases

- Hotels' own card fields.
- 存到飞书 from a card, travel time and weather on the cards.
- Preference memory (server-side, private), trip cards, and handing a chosen place to the backend V to book.

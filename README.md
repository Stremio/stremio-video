# stremio-video

Abstraction layer on top of different media players

## Development

Run `node --test` and `npm run lint`.

### Samsung embedded subtitles

AVPlay selection indices are not container track numbers. Subtitle metadata is
matched in media order within its type, accounting for omitted bitmap tracks
only when the complete candidate list matches the native list.

On Tizen 6.5, a verified 32-container-entry limit is handled only when the native
video, audio codec and subtitle counts reconcile with that prefix. Other partial
or ambiguous lists retain native metadata instead of borrowing another track's
language. Metadata is fetched after native preparation and belongs only to the
active source; late responses cannot relabel a subsequent movie. This does not
add a decoder or expose tracks AVPlay omitted. Audio selection and source/native
audio matching are unchanged.

Metadata requests use the configured streaming server, retaining the existing
loopback default for callers that do not supply one.

Language tags are preserved as supplied by the metadata service. A service that
reports `por` for both Brazilian and European Portuguese keeps both named
variants under Portuguese; regional grouping requires a service-side tag fix.

The captured regression fixture retains the first 33 container entries so it
exercises the limit without retaining unnecessary source data. The per-type
matching precedent is [Stremio/stremio-video#203](https://github.com/Stremio/stremio-video/pull/203);
the truncated-list case is tracked in [Stremio/stremio-bugs#3009](https://github.com/Stremio/stremio-bugs/issues/3009).

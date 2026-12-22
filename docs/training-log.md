# The training log

With **Record Training Data** on (the Training panel), Helm keeps a log in each tree's folder,
`trees/<tree>/training.jsonl`, of what is generated there and what is done with it. It's raw material for training
a model on your choices: preference pairs (the continuation you went on with against a sibling you culled), plain
text (the lines you kept, your edits and your own writing), or a judge that expands and culls like you. Helm only
records; turning the log into training data is left to whatever trains.

The log is recorded from Helm's own actions, so it's exact: a generation's prompt is the text the model was sent,
and its continuations are the text that came back, before anyone edited them.

Where it lives: Helm's user data folder (`%APPDATA%\helm` on Windows, `~/Library/Application Support/helm` on macOS,
`~/.config/helm` on Linux), in `trees/<tree>/`. It moves when the tree is renamed and goes to the Recycle Bin with a deleted tree.
An extracted subtree or an imported tree starts without one. **Export Training Data** copies every tree's log, with
the tree's `tree.json` as it is at that moment, into a new folder `helm-training-<date>/` with a `manifest.json`
(`format`, `version`, `exported`, `trees`).

## Format

One JSON object per line, appended in order. Every line has `t`, its type. Events also have `ts` (milliseconds
since 1970) and `by`, who did it: `"user"`, `"copilot"`, `"auto-bookmark"` (the Actions panel's automatic
bookmarking), or `"<type>:<name>"` for an agent (`"scout:Explorer"`, `"witness:..."`, `"trident:..."`; a
campaign's two phases are `"scout:<campaign> (campaign scout)"` and `"witness:<campaign> (campaign witness)"`).
Nodes are named by their ids in `tree.json`.

Texts are stored once each, by hash, and events refer to the hash:

- `{"t":"log","v":1}` the first line.
- `{"t":"text","h":"<hash>","s":"<text>"}` a text, written before the first event that refers to it. A hash may
  appear more than once (a write made while the window closed); the texts are the same.

Events:

- `gen`: a generation. `node` is the node expanded and `path` the hashes of the texts from the root to `node`, in
  order: **the prompt is those texts joined with nothing between them**, exactly as sent. `via` is `"tinker"`,
  `"openrouter"` or `"custom"` (a custom endpoint), and `format` is `"raw"` (the prompt continued as plain text) or
  `"chat"` (sent as a chat message, so the reply isn't a continuation in the model's own distribution). `model` is the
  model name or `tinker://` checkpoint path, then `temperature`, `top_p`, `max_tokens`. `out` lists the
  continuations, one request each, all from the same prompt: `{node, h, finish, promptTokens, tokens}`, where `node`
  is the child holding it, `h` its text as generated, `finish` the API's finish_reason (`"stop"`: the model ended the
  text itself; `"length"`: cut off at `max_tokens`) and the token counts are the API's usage, when it gave them.
  `failed` counts requests that returned nothing.
- `cull`: `node` was deleted, `h` its text at that moment. `removed` lists its descendants, deleted with it.
- `add`: `node` was made empty under `parent`, for someone to write. Its text arrives in `edit` events.
- `edit`: `node`'s text became `h`. Recorded once per stretch of typing: when the user moves to another node, does
  something else that's recorded, switches trees or closes Helm. Only the user edits.
- `bookmark`: `node`'s bookmark turned on (`on: true`) or off.
- `split`: `node`, whose text was `h`, now holds only the first `at` characters (UTF-16 units, as in JavaScript); a
  new node `child` holds the rest and takes `node`'s children.
- `merge`: `node`'s text was appended to `into`, its parent; `node` is gone and its children are `into`'s.
- `prune`: Cull and Merge to Bookmarks: `removed` were deleted, then each `[node, into]` in `merges` was merged.

Generations are recorded once all their requests are back, so other events can come between the `gen` and the
actions on its children; a child's identity is its node id, whatever happens to its text.

## Reading it

- **Prompt and continuation, exactly**: `prompt = "".join(text[h] for h in gen.path)`, continuation `text[out.h]`.
  Tinker tokenizes the prompt as plain text with no start token, reading even `<|endoftext|>` as plain characters,
  so the model's tokenizer with special tokens off gives the tokens the model saw (`promptTokens` lets you check).
  A continuation the model ended has `finish: "stop"`: append the end-of-text token yourself. Tinker writes
  `<|endoftext|>` out at the end of such a text; Helm 1.7.1 and later drop it (the node carries `ended` instead and
  the editor marks the end), while texts logged by 1.7.0 still end with it. One with U+FFFD in it lost some sampled bytes and can't be turned back into
  the exact tokens.
- **What the user kept**: a child the user went on with: a later `gen` by the user on it, a user `bookmark` on it,
  or a user `add` under it. A child the user culled: a user `cull` on it. Children from one `gen` share a prompt, so
  kept against culled siblings make preference pairs; a sibling left alone is a weaker negative.
- **On-policy samples**: `via: "tinker"` and `format: "raw"` are continuations sampled from the model on Tinker,
  Inkling 2 Mini Base or a `tinker://` checkpoint (the log doesn't say which base model a checkpoint came from).
- Agents' actions are in the log with their own `by`: leave them out to learn only from the user's choices.

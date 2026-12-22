---
name: telegram-mcp-worker
description: This skill should be used whenever a task involves Telegram through the telegram MCP server - "send this to Telegram", "post to my channel", "send this file / PDF / photo / video to the channel", "upload a local file to Telegram", "which channels or chats does the bot have", "make a poll", "add buttons", "edit / delete / pin / forward that post", "download the file from this t.me link", or checking the bot's updates and webhook. Explains which tool to use, how to send local files, how to find a chat_id, and how to fix common errors.
---

# Using the Telegram MCP

The `telegram` MCP server gives access to the whole Telegram Bot API. The bot
token lives on the server: never ask the user for it.

## Pick the tool

| Goal | Tool |
|------|------|
| Send a file from disk | `get_upload_link`, then run its curl command |
| Find a channel or chat ID | `list_chats` |
| Send text, or a file by URL / `file_id` | `telegram_call` |
| Anything else in the Bot API | `telegram_find`, then `telegram_call` |
| Learn the shape of rich posts, albums, buttons, polls | `telegram_format` |
| Download a file by `file_id` | `download_file` |
| Download the file in an existing message | `get_message_file` |
| Read a telegra.ph page | `telegraph_read` |
| Publish or edit a telegra.ph page | `telegraph_write` |
| Record or check what was already posted | `mark_trail`, `get_trail`, `get_trail_stats` |

If a tool is missing from the server, the deployment is older than this skill.
Say so and fall back to `telegram_call`.

`telegram_call` takes a camelCase method and a `params` object:

```json
{"method": "sendMessage", "params": {"chat_id": "@mychannel", "text": "Hello"}}
```

## Choose the chat first

1. Use the chat the user named. A public channel works as `@username`; a
   private one needs its numeric ID, which starts with `-100`. If the user
   gives a bare number such as `1234567890` for a channel (as in
   `t.me/c/1234567890/5`), use `-1001234567890`.
2. If only a title is known, call `list_chats` and match it. If several match,
   ask.
3. If it is not listed, ask for its `@username` or ID and call `getChat` on it.
   That also adds it to the list. The Bot API cannot discover chats itself, so
   an absent chat does not mean the bot is not in it.

**Leaving out `chat_id` sends to the server's default chat, not to the
channel.** Always pass it when the user named a destination.

Posts are visible to subscribers at once. Post to a channel only when the user
asked for it, and do not send test messages there.

## Telegraph pages

`telegraph_write` turns Markdown into a public telegra.ph page and returns its
URL; send that URL with `sendMessage` to post it. Pages cannot be deleted, so
publish one only when the user asked for it. To edit, read the page with
`telegraph_read`, change the Markdown, and write the whole body back with
`page` set. Only pages this server created can be edited. For a long post
inside Telegram, prefer `sendRichMessage`.

## Send a file

**From disk (up to 50 MB):** call `get_upload_link`:

```json
{"chat_id": "@mychannel", "type": "document", "caption": "Weekly report"}
```

Run the returned curl command with the real path. Notes:

- `document` keeps the file unchanged. `photo` and `video` display inline, but
  Telegram compresses photos and limits them to 10 MB.
- The chat and caption are fixed in the link. To change them, get a new link.
- Run the command once: each run posts the file again. After a timeout, check
  with the user before repeating it.
- Links expire after 15 minutes.

**From a URL:** pass a direct https link as the file field. The server
downloads it (up to 50 MB):

```json
{"method": "sendDocument", "params": {"chat_id": "@mychannel", "document": "https://example.com/report.pdf"}}
```

**Already on Telegram:** pass its `file_id` the same way.

**No shell:** a small file (under about 10 KB) can go as
`{"base64": "...", "filename": "..."}` in the file field. Never do this for a
bigger file such as a docx, PDF or video. Tell the user it cannot be sent from
here and ask for an https link to it.

A local path string such as `"/tmp/report.pdf"` never works in
`telegram_call`, because the server cannot read the agent's disk.

## Write posts

- Limits: 4096 characters for a message, 1024 for a caption. For longer or
  structured posts use `sendRichMessage`.
- Call `telegram_format` with the topic (`rich_message`, `media`,
  `reply_markup`, `poll`) before building those payloads. Do not guess them.
- With `parse_mode: "HTML"`, escape `<`, `>` and `&` in ordinary text. It is
  safer than MarkdownV2, which needs many more characters escaped.
- Sends return a `message_id`. Keep it: `editMessageText`, `deleteMessage`,
  `pinChatMessage` and replies need it.

## Read

- Bots cannot read chat history or search old messages. Say so instead of
  looking for a method.
- To get the file in `t.me/c/1234567890/150`, call `get_message_file` with
  that `link`. On an older server without `link`, pass `from_chat_id`
  `-1001234567890` and `message_id` `150`. The download URL expires in about an hour.
- `getWebhookInfo` shows whether a webhook is set. If its `url` is empty,
  `getUpdates` works. If not, `getUpdates` fails and updates go to the webhook;
  do not delete the webhook unless the user asks.

## Fix errors

| Error | Meaning and fix |
|-------|-----------------|
| `unauthorized` / 401 from the MCP server | The client's `MCP_AUTH_TOKEN` is missing or wrong. Tell the user. |
| `invalid_ticket` | The upload link expired. Call `get_upload_link` again. |
| curl cannot connect, or a proxy returns 403 | The sandbox blocks the server's host. Ask the user to allow that host in the environment's network settings, or send by URL. |
| `chat not found` | Wrong ID (often a missing `-100`), or the bot is not in the chat. |
| `need administrator rights`, `not enough rights`, `CHAT_WRITE_FORBIDDEN` | The user must make the bot a channel admin with "Post messages". |
| `bot can't initiate conversation with a user` | That person must press Start on the bot first. |
| `can't parse entities` | Broken formatting. Fix the escaping or drop `parse_mode`. |
| 429 with `retry_after` | Wait that many seconds. The server already retried. |

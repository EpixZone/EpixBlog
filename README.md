# Epix Blog

Publish your thoughts, uncensored. A decentralized blogging platform on [EpixNet](https://epixnet.io).

## Features

- Markdown and rich text editing with selection-based formatting controls
- Code syntax highlighting
- Image zoom and optional video embeds
- Owner-managed xID posting access for linked devices
- Per-user comments with xID authentication
- Like/vote system for posts and comments
- Follow subscriptions for updates
- Cloneable — anyone can spin up their own blog
- 8 language translations

## Structure

```
epix18l0gy59ka9ka89wm9mwsspfmkcv9tvf7g0cs6f/
├── index.html
├── content.json
├── dbschema.json          # EpixBlog DB (v2)
├── LICENSE                # MIT
├── css/
│   └── all.css            # Bundled stylesheet
├── alloy-editor/          # WYSIWYG editor
│   ├── all.css
│   └── all.js
├── js/
│   ├── EpixBlog.js        # Main app (extends EpixFrame)
│   ├── Comments.js        # Comment system
│   ├── lib/               # jQuery, EpixFrame, marked, highlight, zoom, identicon
│   └── utils/             # InlineEditor, Meditor, User, Follow, etc.
├── languages/             # de, es, fr, it, nl, pl, pt-br, zh
├── data/
│   └── data.json          # Blog posts and settings
└── data-default/
    ├── data.json           # Template for cloned blogs
    └── users/
        └── content-default.json
```

## Posting from multiple devices

1. As the blog owner, open **Posting access** in the sidebar or mobile menu. Enter a registered xID such as `alice.epix`, choose **Allow posting**, and confirm to sign and publish the updated rules.
2. On each device, connect an identity linked to that xID. On the home page choose **Post as alice.epix**, enter the title and Markdown body, and choose **Sign and publish**. Each device uses its own identity key. Keep the blog private key on the owner device.
3. Choose **Remove access** or authorize a different xID. After you confirm, EpixBlog automatically syncs posts and comments before changing access. The former author can still comment but cannot publish new posts. Existing posts keep their bylines, links and comment threads.

If the blog is paused, the sync fails, or EpixBlog receives no confirmation within two minutes, posting access stays unchanged. Retry the same action to start a fresh sync.

The owner can authorize one xID at a time. The grant lives in the signed `data/users/content.json` include and permits a `posts.json` merge file in just that xID's directory. The node merges independently signed posts from linked devices. The owner keeps the original **Add new post** and editing controls for `data/data.json`. The xID composer creates new posts only.

When access changes, the owner signs a snapshot of the outgoing author's synced posts and comments in the same update that removes posting permission. New readers can see this history even if the node rejects the former author's old manifest. A later edit or deletion takes precedence over the saved copy of that comment. The snapshot cannot include entries the owner has never received. If a declared file is missing from the index or the rules would exceed the transfer limit, the change stops before writing.

## Blog logo

A blog using the template logo shows its domain's xID avatar when the signed domain points back to the blog. Owners can open **Blog logo** in the sidebar (under the menu on mobile) to choose their own xID avatar or upload an image. Use **Sign & Publish new content** to share the logo with readers. **Use blog default** restores the original behavior.

## Tab icon

Owners can open **Tab icon (favicon)** in the same sidebar to use the current blog logo, upload a PNG, JPEG or WebP, or restore the original tab icon. Choose **Sign & Publish new content**, then reopen the blog tab to see the new icon in the browser. An uploaded icon stays with the blog when it is shared.

## Database

- **File:** `data/epixblog.db`
- **Tables:** `post`, `xid_post`, `archived_post`, `comment`, `comment_record`, `archived_comment`, `comment_vote`, `post_vote`

## Tech Stack

- Vanilla ES6 JavaScript (no build step)
- jQuery + Alloy Editor
- EpixFrame WebSocket bridge
- marked.js + highlight.js
- DOMPurify 3.5.1 for xID Markdown, vendored from `dompurify/dist/purify.min.js` with the [license](js/lib/DOMPurify-LICENSE)
- All JS wrapped in IIFEs

## License

MIT

## Tests

Use Node.js 22.13+ for built-in SQLite support and run the dependency-free tests with `node --test tests/*.test.cjs`.

The editing browser suite uses the real page and editor libraries with an in-memory EpixFrame file store. It covers grouped saves, cancel/retry behavior, lazy loading, navigation blocking, comment saves, mobile controls, and selection-based formatting in both editor views:

```sh
npm install --prefix /tmp/epixblog-browser-tests playwright
/tmp/epixblog-browser-tests/node_modules/.bin/playwright install chromium
EPIX_BROWSER_TEST_TOOLS=/tmp/epixblog-browser-tests/node_modules node tests/editing-browser.cjs
```

Set `EPIX_BROWSER_TEST_OUTPUT` to a directory to save screenshots.

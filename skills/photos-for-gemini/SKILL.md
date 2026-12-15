---
name: photos-for-gemini
description: Gets an image the user attached in the chat, or keeps in Google Drive, to Gemini (generate_image, generate_video, ask_gemini) by making a temporary public link through Google Drive. Use it when they want Gemini to use, edit, animate or review a photo that has no public link.
---

# User photos for Gemini

The Gemini tools (`reference_images` in `generate_image`, `image_url` in `generate_video`, `image_urls` in `ask_gemini`) only accept an http(s) address that returns the image itself. A chat attachment has no address. This skill creates a temporary address through the user's Google Drive, uses it, and deletes it afterwards, with no work for the user.

## When nothing is needed

- A link returned by this Gemini server (`.../files/...`): use it directly.
- A direct public link to an image (it opens the image, not a page): use it directly.

## What you need

1. **The Google Drive connector** enabled in this conversation. Without it, say in one sentence that the Google Drive connector solves this, and ask for a direct public link to the image.
2. **A folder of the user's shared as "Anyone with the link"**. Look for this folder's link in the conversation and in what you know about the user. If you don't know it, ask once, in one sentence, and offer to create one:
   - If they accept, create the folder `Gemini – temporary images` in their Drive (`create_file` with `contentMimeType: application/vnd.google-apps.folder`) and share it with `share_file`, `permissionId: "anyoneWithLink"`, `role: "reader"`. Ask for their OK before sharing, because this makes anything placed there public.
   - If they give a link, take the folder ID (the part after `/folders/`).
   - Check with `get_file_metadata` that it is a folder and that `visibility` is not `PRIVATE`/`limited`. If it is, explain in one sentence and ask them to change sharing to "Anyone with the link".
   - Never use another user's folder, or a folder you only know from an example.

## Step by step

1. **Put the image in the public folder.**
   - **Chat attachment:** find the file (usually in `/mnt/user-data/uploads/`), compute its SHA-256 (`sha256sum <file>`) and upload it with `create_file`:
     - `title`: the original file name
     - `parentId`: the public folder's ID
     - `contentMimeType`: the real type (`image/jpeg`, `image/png`, `image/webp`…)
     - `disableConversionToGoogleType: true`
     - `base64Content`: `sha256:<hash>:<absolute path>` (a file reference; don't type out the base64)
     Check that the returned `fileSize` matches the file's size.
   - **An image already in their Drive** (a `drive.google.com/file/d/<ID>/...` link or a file name): copy it into the public folder with `copy_file`. Don't change the original's sharing.
   - **An image they haven't attached:** ask them to attach the photo in this conversation. That's the only step for them.
2. **Build the direct link:** `https://drive.google.com/uc?export=download&id=<file ID in the public folder>`.
3. **Call the Gemini tool** with this link in the image field.
   - If the server answers that it isn't an image (`text/html`), the file isn't public: check the folder's sharing.
   - HEIC files may fail; if you can run code, convert to JPEG before uploading.
4. **Clean up when done** (when the tool returns the final result, not a `job_id` that's still running):
   - Move the file out of the public folder with `update_file`, `parentId: "root"`. This already cuts off public access.
   - Then trash it with `trash_file`. Trashing alone does **not** cut off access: a trashed file inside the public folder still opens through the link.
   - If the user will keep using the same photo (for example, for more variations), keep it until they're done and clean up at the end.
5. **Say in one line** what you did: that the photo was public only while in use and has already left the public folder.

## Precautions

- Anything in the public folder can be opened by anyone with the link while it's there. Only upload the image the user asked to use.
- Don't upload documents, screenshots with personal data or photos of other people unless the user explicitly asks.
- Images only: if the attachment isn't an image, say that Gemini here only takes images.

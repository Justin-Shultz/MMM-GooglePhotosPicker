# MMM-GooglePhotosPicker

A full-screen photo slideshow for [MagicMirror²](https://magicmirror.builders/), using photos you
pick in Google Photos.

Since March 2025, Google no longer lets apps read your Google Photos library or albums on their own,
which broke the older Google Photos modules. This module uses Google's
[Photos Picker API](https://developers.google.com/photos/picker) instead: you choose photos in
Google's own picker (an album's **Select all** works), and the module downloads them to the mirror.
Pick once and they stay; come back whenever you want to add more.

![The setup page, where you connect Google Photos and add photos](docs/example.png)

## Features

- Full-screen background slideshow behind your other modules.
- Photos are cached on the mirror, so the slideshow keeps working offline.
- Photos already on the mirror are skipped, so re-picking a whole album only adds the new ones.
- Change photos every 15 seconds up to once a day (at midnight).
- Fade, slide or zoom transitions, or none.
- Optional caption with the date taken, camera or file name.
- Thin progress bar showing time until the next photo.
- Setup page on your network for signing in, adding photos and removing them.

## Install

```bash
cd ~/MagicMirror/modules
git clone https://github.com/Justin-Shultz/MMM-GooglePhotosPicker
```

There are no npm packages to install.

## Config

Add it to `config/config.js`. Use `fullscreen_below` so everything else draws on top:

```js
{
	module: "MMM-GooglePhotosPicker",
	position: "fullscreen_below",
	config: {
		interval: "2m",
		transition: "fade",
		fit: "cover",
		showDateTaken: true
	}
},
```

To use the setup page from another device (your phone or PC), MagicMirror must listen on the network:

```js
address: "0.0.0.0",
ipWhitelist: [], // [] allows any device on your network
```

## Setup

Open `http://<mirror-ip>:8080/MMM-GooglePhotosPicker/` and follow the steps there.

### 1. Create a Google client ID (one time, about 5 minutes)

Google requires each mirror to use its own client ID:

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project (any name).
2. **APIs & Services → Library**: enable **Photos Picker API**.
3. **APIs & Services → OAuth consent screen**: choose **External**, fill in an app name and your
   email, and add yourself as a test user. Then click **Publish app**; in "Testing" mode Google
   signs you out every 7 days.
4. **Credentials → Create credentials → OAuth client ID**, type **Web application**.
5. Under **Authorized redirect URIs**, add the address shown on the setup page
   (`http://localhost:8080/MMM-GooglePhotosPicker/api/auth/callback`, or with your port).
6. Copy the client ID and secret into the setup page and save.

When you sign in, Google warns that the app isn't verified. That's expected: it's your own app.
Click **Advanced → Go to (your app name)**.

### 2. Connect

Click **Connect Google Photos** and sign in. If you're on another device, Google's redirect to
`localhost` won't load there; copy the full address from the address bar and paste it into the
setup page to finish.

### 3. Add photos

Click **Add photos from Google Photos**, pick photos in the window that opens, and click **Done**.
The mirror downloads them and adds them to the slideshow. Repeat whenever you want to add more.
Remove single photos or all of them from the same page.

## Update

```bash
cd ~/MagicMirror/modules/MMM-GooglePhotosPicker
git pull
```

Restart MagicMirror afterwards.

## Options

| Option | Default | Description |
|---|---|---|
| `interval` | `"2m"` | How long each photo stays up: `15s`, `30s`, `1m`, `2m`, `3m`, `5m`, `10m`, `15m`, `30m`, `1h`, `2h`, `4h` or `daily` (changes at midnight). A number means seconds. |
| `transition` | `"fade"` | `fade`, `slide`, `zoom` or `none`. |
| `transitionDuration` | `1500` | Transition length in milliseconds. |
| `fit` | `"cover"` | `cover` fills the screen (crops edges); `contain` shows the whole photo with black bars; `auto` decides per photo: `cover`, unless that would crop more than `maxCrop`, then `contain`. |
| `maxCrop` | `0.2` | With `fit: "auto"`: the largest share of a photo (0 to 1) that may be cropped. On a 16:9 screen, 0.2 fills the screen with 16:9 and 3:2 photos and shows 4:3 and portrait photos whole. |
| `shuffle` | `true` | Random order. |
| `order` | `"newest"` | When `shuffle` is off: `newest`, `oldest` (by date taken) or `added`. |
| `showDateTaken` | `true` | Show the date the photo was taken. |
| `dateFormat` | `{ year: "numeric", month: "long", day: "numeric" }` | [Intl.DateTimeFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat/DateTimeFormat#options) options for the date. |
| `showCamera` | `false` | Show the camera make and model. |
| `showFileName` | `false` | Show the file name. |
| `captionPosition` | `"top-center"` | `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-center` or `bottom-right`. |
| `showProgressBar` | `true` | Thin bar along the bottom that fills over each photo's time. Colors via the `--gpp-progress-*` CSS variables. |
| `dimming` | `0.25` | 0 to 1. Darkens photos so text on top stays readable. |
| `dataPath` | `"~/.mmm-googlephotospicker"` | Where sign-in tokens and downloaded photos are kept. |
| `downloadWidth` / `downloadHeight` | `3840` / `2160` | Photos are downloaded to fit inside this size. |

## Privacy

Your client secret, sign-in tokens and photos stay on the mirror, in `dataPath`, outside the
MagicMirror folder. The module only has access to photos you pick; it can't see the rest of your
library. Anyone on your network who can open the setup page can add or remove photos, so keep
`ipWhitelist` limited if that matters to you.

## Limitations

- No automatic album sync. Google's rules require you to pick photos yourself; that's the
  trade-off for the Picker API.
- Videos are skipped.
- The duplicate check uses Google's photo ID, so the same picture uploaded twice counts as two photos.

## License

MIT

If this module is useful to you, you can [buy me a coffee on Ko-fi](https://ko-fi.com/justin23111).

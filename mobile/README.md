# chalo store apps (App Store + Play Store)

The iPhone and Android apps are a native shell (Capacitor 9) around the live app at
**getchalo.pk/app**. Same code as the website, so every change pushed to the site shows up
in the apps too, without a store update. The shell adds the native parts the stores expect:

| Feature | iPhone | Android |
|---|---|---|
| Sign in | **Sign in with Apple** + native Google sheet | Native Google sheet |
| Notifications | Apple push (APNs), text shown even when chalo is closed | Firebase (FCM), same |
| Links | getchalo.pk/app/… and /i/… open the app (universal links) | Same (app links) |
| Share | Native share sheet (Pakka ticket image, plan invite) | Same |
| PlanChat | Camera/library picker, voice notes | Camera or Gallery choice, voice notes |
| Other | Splash screen, offline screen, portrait only, iPhone only | Back button, splash, offline screen |
| Account | "Account delete karo" in profile (store rule) | Same |

App ID / bundle ID: **pk.getchalo.app** · Name on the phone: **chalo**

## How builds work

No Mac or Android Studio is needed. Every push that changes `mobile/` runs
**GitHub → Actions → Store apps**, which builds both apps on GitHub's machines:

- **Android:** always makes a test APK (download from the run's *Artifacts*, install on any
  Android phone). With the upload key secrets it also makes the signed `.aab` for Play Console.
- **iPhone:** always compiles the app. With the Apple secrets it signs it and uploads it to
  App Store Connect, where it shows up in TestFlight.

To rebuild by hand: Actions → Store apps → *Run workflow*.

## Setup checklist

Do these once. Anything marked **(Hostinger)** is an environment variable in Hostinger's
Node.js settings; **(GitHub secret)** / **(GitHub variable)** go in the repo under
Settings → Secrets and variables → Actions. Never paste keys into a chat.

### 1. Firebase (Android notifications)
1. console.firebase.google.com → Add project "chalo" (Analytics off is fine).
2. Add app → Android → package name `pk.getchalo.app` → download `google-services.json`.
   Put its base64 in **GOOGLE_SERVICES_JSON (GitHub secret)**.
3. Project settings → Service accounts → *Generate new private key* → paste the whole JSON
   (or its base64) into **FCM_SERVICE_ACCOUNT (Hostinger)**.

### 2. Google sign-in in the apps (Google Cloud Console, same project as the website's client)
1. Credentials → Create OAuth client → **iOS**, bundle ID `pk.getchalo.app`.
   Put the client ID in **GOOGLE_IOS_CLIENT_ID (Hostinger)** *and* **GOOGLE_IOS_CLIENT_ID (GitHub variable)**.
2. Credentials → Create OAuth client → **Android**, package `pk.getchalo.app`, SHA-1 of the
   upload key (printed by the Android build once the key is added). After the first Play upload,
   add a second Android client with the **Play App Signing** SHA-1 (Play Console → App integrity).

### 3. Apple (after the Developer Program enrollment is approved)
1. Note the **Team ID** (developer.apple.com → Membership) → **APPLE_TEAM_ID (Hostinger and GitHub secret)**.
2. Keys → + → enable **Apple Push Notifications service** → download the `.p8` (only once!).
   → **APNS_KEY** (file contents or base64) and **APNS_KEY_ID (Hostinger)**.
3. App Store Connect → Users and Access → Integrations → App Store Connect API → + key with
   **Admin** access → **ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_BASE64 (GitHub secrets)**.
   (Admin lets the build create the certificates and the App ID with Push, Sign in with Apple
   and Associated Domains by itself.)
4. App Store Connect → Apps → + New App → iOS, name "chalo", bundle ID `pk.getchalo.app`.

### 4. Google Play (after the organization account is approved)
1. Create the app "chalo" in Play Console, turn on Play App Signing.
2. Upload key: a `.jks` file → **ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD,
   ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD (GitHub secrets)**.
3. Put the **Play App Signing SHA-256** (and the upload key's) in
   **ANDROID_CERT_SHA256 (Hostinger)**, comma separated. That turns on
   getchalo.pk/.well-known/assetlinks.json so plan links open the app.
4. Data safety form: account info (name, email), photos/audio (PlanChat), app activity.
   Account deletion URL: **https://getchalo.pk/privacy#delete**.

### 5. Store review
- **Early access gate:** reviewers can't get in without an invite. Make an invite link in
  /admin/access (label "App review", max 5 uses) and put it in the review notes for both
  stores, e.g. "Open getchalo.pk/i/CODE on the device, then sign in with Apple/Google."
- Privacy policy: https://getchalo.pk/privacy · Support: support@getchalo.pk
- Apple asks why this isn't "just a website" (guideline 4.2): native sign-in with Apple,
  native push, universal links, native share sheet, camera and mic in PlanChat.

## Hostinger env vars added for the apps (all optional; nothing changes until they're set)
`FCM_SERVICE_ACCOUNT` · `APNS_KEY` · `APNS_KEY_ID` · `APPLE_TEAM_ID` · `GOOGLE_IOS_CLIENT_ID` ·
`ANDROID_CERT_SHA256` · (rare) `GOOGLE_EXTRA_CLIENT_IDS`, `APPLE_SERVICE_ID`, `APP_BUNDLE_ID`

## For developers
```
cd mobile
npm ci                # Node 24+
npm run bridge        # rebuilds ../public/app/native.js from bridge/native.js (commit it)
npx cap sync          # copies config + plugins into android/ and ios/
npm run assets        # regenerates icons/splash from assets/
```
- `capacitor.config.json` points the apps at `https://getchalo.pk/app/`; `www/offline.html`
  is shown when there's no internet.
- The web app detects the shell (`window.Capacitor.isNativePlatform()`), loads
  `/app/native.js`, and uses `window.ChaloNative` for sign-in, push and share.
- Server side: `app/native.js` (APNs/FCM sending, Apple token check, /.well-known files),
  `/api/auth/apple`, `/api/push/native`, `/api/me/delete` in `app/routes.js`.

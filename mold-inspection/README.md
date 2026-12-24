# Mold inspection app

A phone-first web app for inspectors: a front photo of the home, job details, measurements, rooms, moisture readings, photos, samples,
findings, a PDF report, and a PDF estimate. Staff sign in and share the same list of jobs.

## Try it on a computer

Needs [Node.js](https://nodejs.org) 22.13 or newer.

    npm install
    npm start

Open http://localhost:3000. The first visit asks for the **setup code** printed in the terminal,
then creates the owner account. Go to Settings to enter the business name, logo, license number,
prices, and staff.

## Put it online

Use any host that runs a Docker container **with a persistent disk** and gives you HTTPS.
Static hosts and hosts that wipe the disk on restart will not work.

1. Deploy this folder using its `Dockerfile`.
2. Attach a persistent disk mounted at `/data`, writable by user id 1000.
3. Set `SETUP_CODE` to a long random value, used once to create the owner account.
4. Point your domain at it, and run a single instance.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` (`/data` in Docker) | Database, photos, and logo |
| `SETUP_CODE` | random, printed in the log | Needed once to create the owner |
| `NODE_ENV` | `production` in Docker | Turns on HTTPS-only cookies and trusts one proxy in front |

**Back up `DATA_DIR`.** It holds every inspection, photo, and account. Stop the app or use a disk
snapshot, so the database is copied in one consistent piece.

## Property lookup

**Look up property** fills in building size, year built, type, and lot size from Florida's public tax
rolls. The app keeps its own copy, so lookups are instant. Load each county you work in:

    node tools/import-parcels.js Sarasota Manatee

It takes a couple of minutes per county and can run while the app is running. In Docker, use
`docker exec <container> node tools/import-parcels.js Sarasota`. Repeat it about once a year. Owner
names are never downloaded. The data comes from the state's Florida Statewide Cadastral service;
counties report it yearly, so recent additions may be missing. Always check it on site.

## Good to know

- With no signal, an inspection that is already open keeps working. Edits and new photos stay on
  the phone and upload later. Opening the app or starting a job needs a connection.
- Captions and photo removal need a connection.
- Completing an inspection locks it. Anyone signed in can reopen it. Only the owner can delete.
- A forgotten inspector password is reset by the owner in Settings. There is no email reset, so
  keep the owner password somewhere safe.

## Code

`server.js` API and sign-in, `db.js` database, `pdf.js` PDFs, `public/model.js` record shape and
estimate math shared by browser and server, `public/app.js` screens and syncing.
Run tests with `npm test`.

`node demo/build.js <output folder> [parcels.db] [city]` builds a demo that runs in the browser with no server.
It reuses the real screens and PDF code, and has no sign-in, so never use it for real customers.

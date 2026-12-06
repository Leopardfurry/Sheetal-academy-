# Sheetal Academy — Backend

Dependency-free Node.js API + static server for the Sheetal Academy website.

## Folder structure

```
sheetal academy v2/
├── server.js        # HTTP server + REST API + static file serving
├── package.json     # scripts: start / dev
├── .env.example     # environment variable template
├── data/            # created automatically; stores enquiries.json
└── README.md
```

## Run

```bash
# From the project root
npm run server

# Or from inside this folder
cd "sheetal academy v2"
npm start
```

The server listens on **http://localhost:4000** by default and serves the built
site from `../dist`. Run `npm run build` once before starting it.

During frontend development, keep using the Vite dev server:

```bash
npm run dev          # http://localhost:5173
npm run server       # http://localhost:4000 (API)
```

## Environment variables

| Variable           | Default                                              | Purpose                              |
| ------------------ | ---------------------------------------------------- | ------------------------------------ |
| `PORT`             | `4000`                                               | Port to listen on                    |
| `HOST`             | `0.0.0.0`                                            | Interface to bind                    |
| `ADMIN_TOKEN`      | _(empty = admin disabled)_                           | Token for listing/deleting enquiries |
| `ALLOWED_ORIGINS`  | `http://localhost:5173,http://127.0.0.1:5173`        | CORS allow-list                      |

## API

### `GET /api/health`

```json
{ "ok": true, "service": "sheetal-academy-api", "uptimeSeconds": 12, "time": "..." }
```

### `POST /api/enquiries`

Create a new course enquiry.

```bash
curl -X POST http://localhost:4000/api/enquiries \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Riya Sharma",
    "phone": "9503451255",
    "email": "riya@example.com",
    "course": "Spoken English",
    "message": "Please share batch timings."
  }'
```

Response `201`:

```json
{ "ok": true, "id": "..." }
```

Validation errors return `422`:

```json
{ "ok": false, "errors": ["Please enter your name."] }
```

Rate limit: 20 submissions per IP per 10 minutes.

### `GET /api/enquiries` (admin)

Requires `ADMIN_TOKEN`.

```bash
curl http://localhost:4000/api/enquiries \
  -H "Authorization: Bearer <ADMIN_TOKEN>"
```

### `DELETE /api/enquiries/:id` (admin)

```bash
curl -X DELETE http://localhost:4000/api/enquiries/<id> \
  -H "Authorization: Bearer <ADMIN_TOKEN>"
```

## Data storage

Enquiries are stored in `backend/data/enquiries.json` (created automatically).
For production, replace this with a database (SQLite/Postgres) as the site grows.

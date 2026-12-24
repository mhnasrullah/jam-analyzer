# jam-analyzer

Ambil data rekaman bug dari Jam.dev, lalu (opsional) minta Claude atau Codex menulis report Markdown.

## Persiapan
- Node.js 18 atau lebih baru, `git`, `bash`
- `claude` dan/atau `codex` sudah terpasang dan login (untuk report)
- Token Jam: buat di https://jam.dev/s/settings/mcp, lalu
  ```bash
  export JAM_PAT=jam_pat_...
  # atau simpan di ~/.config/jam-dev-analyzer/token
  ```
- `npm ci` (hanya untuk mode Playwright)

## Pakai

### Bikin report
```bash
./jam-report.sh https://jam.dev/c/<id>                    # Claude (default)
./jam-report.sh https://jam.dev/c/<id> --engine codex     # Codex
./jam-report.sh https://jam.dev/c/<id> --model <nama>
```
Hasil: `reports/<id>-<engine>-<waktu>.md`. Jalankan satu per satu, karena run paralel bisa bentrok saat `git fetch`.

### Ambil data saja (tanpa AI)
```bash
./jam-analyze.sh https://jam.dev/c/<id> --mcp-only
```

## Pengaturan (environment variable, untuk `jam-report.sh`)
| Variabel | Default | Fungsi |
|---|---|---|
| `JAM_ENGINE` | `claude` | engine default |
| `JAM_REPOS` | `his-frontend`, `his-backend`, `his-go-modules` di `~/Project` | path repo, dipisah spasi |
| `JAM_REF` | `origin/staging` | ref git yang dibaca |
| `JAM_KEEP` | kosong | `1` = simpan folder kerja sementara |

Kode dibaca dari snapshot `JAM_REF`. Branch dan file kerja tidak diubah.

## Hasil
```
raw/<id>-<waktu>/         data mentah
  mcp-summary.md          ringkasan, baca ini dulu
  details.md              timeline
  console-logs.txt        error dan warning
  network-failed.txt      request 4xx/5xx
  network-writes.txt      POST/PUT/PATCH/DELETE beserta body
  network-requests.txt    semua request
  user-events.txt         klik, ketik, navigasi
  frames/                 grid video dan 30 frame
reports/                  report Markdown
```
`raw/` dan `reports/` tidak ikut git.

## Perhatian
- `raw/` bisa berisi request body dan data pasien. Tidak terhapus otomatis.
- `jam-report.sh` mengirim data Jam dan kode yang dibaca ke Anthropic atau OpenAI.
- Report dibuat AI: cek dulu sebelum dipakai.
- Menit `[m:ss]` di `network-requests.txt` dan `network-writes.txt` bisa berbeda titik nol dengan file lain.
- `jam-analyze.sh` tanpa `--mcp-only` juga menjalankan Playwright (`jam-extract.mjs`), yang **menimpa `metadata.json`**. Bagian ini belum diperbarui atau dites.

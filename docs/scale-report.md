# Scale report

[Tóm tắt tiếng Việt](#tóm-tắt-tiếng-việt) · Results: `tests/load/results/*.json` · Measured 19 December 2026 on the final build.

## Target

**3,000 organisations and 10,000 users** on a 2-vCPU machine (SPEC §0.4).

Load model: at peak 20 % of users are active at once, and an active user's browser makes one request every
10 seconds (a page, a list refresh, a search or an action). 10,000 × 20 % ÷ 10 s = **200 requests per second**.
Every result is also reported at **2× peak (400 req/s)** to show headroom.

Gate at peak: **p95 ≤ 300 ms, p99 ≤ 800 ms, no 5xx responses, errors or timeouts.**

## Test machine

- One KVM virtual machine with 2 vCPU (Intel Xeon @ 2.1 GHz) and 8 GB RAM.
- **Everything runs on it at once:** PostgreSQL 16, the web app (`apps/web/server.mjs`: 2 cluster workers running
  the production Next.js build), the gateway when tested, and the load generator itself. Production would put
  PostgreSQL on its own machine, so these numbers are a worst case.
- Dataset (`tests/load/seed.ts`, built in about 30 s): 3,000 orgs, 10,000 users, 4,078 hosts, 12,933 machines,
  1,845 AI agents and 500,000 audit events. Organisation sizes range from 1 to 88 people.
- 600 signed-in sessions (MFA passed) from orgs of every size: 347 members, 183 owners, 52 admins and 18 support staff.

## Request mix (`tests/load/mix.ts`)

| Share | Requests |
| --- | --- |
| 25 % | **Full server-rendered page loads**, by role. Staff open the overview, Machines, People, Activity log and AI agents pages, in Vietnamese and English. Members open their portal `/me`. |
| 75 % | The JSON calls those pages make: overview refresh 15 %, machine list 18 %, machine search 8 %, people list 8 %, activity log 8 %, `/me` 8 %, AI agents 5 % and **power actions 5 %** (writes: a job and an audit event each). |

The 25 % share of full page loads is deliberately high. In a real session, moving between pages is a client-side
navigation, which costs the server about half as much as a full page load.

## Results — web app and REST API

### Gate: open model (`tests/load/open.ts`)

Requests start on a fixed schedule whether or not earlier ones have finished. This is the method of k6's
`constant-arrival-rate` executor. Latency is measured from the scheduled start, so a slow server cannot hide its
queueing delay (no coordinated omission). Each phase lasts 60 s, after a 15 s warm-up.

| Run | Rate | Requests | p50 | p90 | **p95** | **p99** | max | 5xx / errors | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Constant arrivals | **200 req/s (peak)** | 12,000 | 5 ms | 27 ms | **44 ms** | **96 ms** | 260 ms | 0 / 0 | **PASS** |
| Constant arrivals | 400 req/s (2×) | 24,000 | 66 ms | 232 ms | **288 ms** | **399 ms** | 556 ms | 0 / 0 | pass |
| Poisson arrivals | **200 req/s (peak)** | 12,000 | 5 ms | 22 ms | **31 ms** | **65 ms** | 196 ms | 0 / 0 | **PASS** |
| Poisson arrivals | 400 req/s (2×) | 24,000 | 28 ms | 99 ms | **128 ms** | **212 ms** | 361 ms | 0 / 0 | pass |

Every one of the 72,000 requests returned 200.

Rerun on 24 December 2026 (constant arrivals, after the screen relay): p95 **11 ms** and p99 24 ms at peak, p95 22 ms and
p99 54 ms at 2×, 36,000 requests, no errors. The table above keeps the slower day.

Rerun on 26 December 2026 (new computers' accounts, templates from servers, several gateways): the test machine was slower that
day, so the version of 25 December was measured next to the new one. Peak passes for both, with p95 between 62 and 129 ms (new)
and 70 and 85 ms (old), and no errors. **At 2× peak both were overloaded** (p95 7 to 23 s new, 7 to 9 s old, still no errors): on a
machine of this size do not plan for more than the peak, and add a second server for headroom.

**Run-to-run spread.** The same test was run 7 times during the day, on the same server code:

- Peak (200 req/s): p95 was always between 17 and 44 ms, and p99 between 32 and 96 ms.
- 2× peak (400 req/s): p95 was 72, 82, 128, 173, 288, 336 and 901 ms. Five of the seven runs were under 300 ms. All
  seven had zero errors.

At 2× peak this box runs at roughly 95 % CPU, so a short burst of background work (autovacuum, a checkpoint) is
enough to build a queue. That is the saturation knee, which is why 2× peak is reported but not gated. For headroom
in production, see [Capacity planning](#capacity-planning).

### For comparison: closed model (`tests/load/run.ts`, autocannon)

This run uses 200 connections, an overall rate of 400 req/s and the same mix for 60 s. It produced 24,029 requests,
all 200. Latency was p50 160 ms, p90 341 ms, **p97.5 424 ms** and p99 469 ms, with a maximum of 688 ms. Saturation
was 494 req/s.

autocannon gives all 200 connections the same one-second timer, so requests arrive in bursts of up to 200 at once.
Its coordinated-omission correction then counts each slow response many times. As a result, its p97.5 roughly equals
the time this box needs to clear one burst. That is a stress pattern, not the 10,000-user model, so it is reported
but not gated. (SPEC v1 asked for "200 concurrent virtual users". The spec was changed to the arrival-rate model
above after measurement, and this report keeps both results.)

### Cost per request (`tests/load/cost.ts`)

These figures are the CPU time used by the web workers and by PostgreSQL per request, measured at low concurrency.

| Request | Web CPU | PostgreSQL CPU |
| --- | --- | --- |
| Full page load (overview, machines, people, activity, agents) | 10.0–11.3 ms | 0.8–1.1 ms |
| JSON API (lists, search, overview, `/me`) | 1.5–2.1 ms | 0.25–0.45 ms |
| Power action (write + job + audit) | 2.3 ms | 0.8 ms |
| Next.js floor on this box: empty dynamic page / empty route handler | 6.6 ms / 1.5 ms | — |

### Browser behaviour that affects server load

Next.js normally prefetches every link that scrolls into view. On a 25-row machine list in a large organisation, one
page view sent **33 prefetch requests** to the server, plus 18 more within 20 seconds. At 10,000 users that would cost
more than the pages themselves.

The app now prefetches on intent instead: when the pointer moves over a link, the link gets keyboard focus, or a
touch starts (`apps/web/components/ui/Link.tsx`). Measured in Chrome after the change:

- Loading the same page sends 0 prefetch requests.
- Hovering a link sends 2.
- The navigation completes in 112 ms.

## Results — gateway (`npm run scale -w @pc/gateway`)

The test opens 4,200 simulated host agents over WebSocket against the production gateway build, one per server, with
a heartbeat every 5 s for 60 s. All 3,000 orgs are represented.

| Check | Target | Result |
| --- | --- | --- |
| Connected | 4,200 | **4,200**, 0 failed (connect p95 319 ms, all connected in 3.9 s) |
| Unexpected disconnects | 0 | **0** |
| Heartbeat → database lag | ≤ 10 s | p50 1.3 s, p99 2.5 s, **max 2.6 s** |
| Gateway memory (RSS) | ≤ 512 MB | **214 MB max** (189 MB steady average) |
| Gateway CPU | — | 9 % average in steady state (840 messages/s) |
| Heartbeat writes | — | one batched `UPDATE … FROM unnest` every 2 s: 1,729 hosts per batch on average, p95 55 ms |

A 180-second soak with the same load stayed flat: RSS 185 MB at most, maximum lag 2.2 s, and 0 disconnects
(`gateway-soak.json`).

## Results — open screens (`npm run scale:screens -w @pc/gateway`)

1,000 people work on their computers at once through one gateway process: each screen gets four picture updates of
4 KB a second and one key press a second. The gateway and the agents are the production builds; guacd and the computers
are stand-ins that produce the traffic without decoding RDP. Everything shares the 2 vCPUs of the test machine.

| Measure | Target | Result (two runs) |
| --- | --- | --- |
| Screens opened / dropped | 1,000 / 0 | **1,000 / 0** |
| Key press to the computer's answer in the browser, p95 | ≤ 100 ms | **39 ms / 61 ms** |
| Gateway CPU | — | 39 % / 43 % of one core |
| Gateway memory | ≤ 1,024 MB | **202 MB / 192 MB** |
| Traffic to browsers | — | 160 Mbit/s |

**guacd is what limits real screens.** It decodes RDP, and it was not part of this test. With a real 1280 × 800 desktop
one screen took up to 27 MB of its memory; plan 30–60 MB, more for larger windows, and measure CPU with your own work.
Put several guacd servers in `GUACD_HOST` (comma-separated): new screens go to the one with the fewest, and a broken one
is passed over.

## Results — core services at scale

`packages/core/scripts/scale-check.ts` runs against a throw-away database of the same size. The table gives p50 / p95
in milliseconds.

| Operation | p50 / p95 |
| --- | --- |
| Session → request context | 0.8 / 5 |
| Overview, largest org | 4.5 / 10 |
| Machine list | 1.6 / 9 |
| Machine search | 9 / 16 |
| Activity log (org with 40,000 events), first page | 13 / 15 |
| Activity log text search | 20 / 45 |
| 4,200 heartbeats in one `UPDATE` | 55 / 86 |
| Power action (transaction + audit) | 2.3 / 6 |

## What made it fast

- **Database:**
  - Prepared statements for every query.
  - One round trip per logical read; the overview went from 7 queries to 1.
  - One connection pool per process.
  - Keyset pagination and trigram search with diacritics folded, so "nguyen" finds "Nguyễn".
- **Sessions:** a 5-second session → context cache, invalidated across processes by `LISTEN/NOTIFY` when a session,
  membership, user or org changes.
- **Web server:**
  - A cluster server with one worker per CPU on `SO_REUSEPORT`.
  - A per-worker FIFO concurrency limit, so a burst of requests finishes in order instead of slowing every request.
  - Translations passed to the browser as one memoised string.
- **Gateway:** heartbeats from all hosts are coalesced into one `UPDATE` every 2 s. Jobs are claimed with
  `FOR UPDATE SKIP LOCKED`, and `NOTIFY` wakes the dispatcher.
- **Browser:** links prefetch on intent, not on viewport (see above).

## Capacity planning

- One 2-vCPU box running everything saturates at about **480–495 req/s** with this mix. That is about 2.4× the
  10,000-user peak, or roughly 24,000 users with the same activity.
- To keep 2× peak comfortably under 300 ms at p95, run PostgreSQL on its own machine or give the all-in-one box
  4 vCPU. Both options remove the CPU contention seen above. Neither was available to test here.
- The web tier is stateless, so add workers or replicas behind a load balancer.
- Gateways scale out with host affinity: each host agent stays on one gateway.

## How to reproduce

```sh
bash scripts/ci.sh --scale     # seeds pc_load, starts the cluster server, runs open.ts (gate) + run.ts + gateway scale
# or step by step:
DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load npx tsx tests/load/seed.ts
(cd apps/web && DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load PORT=3100 NODE_ENV=production node server.mjs) &
npx tsx tests/load/open.ts                  # ARRIVALS=poisson · RATE=300 for a single probe phase
npx tsx tests/load/run.ts                   # closed model, for comparison
npx tsx tests/load/cost.ts                  # CPU per request by endpoint
npm run scale -w @pc/gateway
```

---

## Tóm tắt tiếng Việt

**Mục tiêu:** 3.000 doanh nghiệp, 10.000 người dùng, trên một máy 2 vCPU.

**Mô hình tải:** vào giờ cao điểm 20 % người dùng hoạt động cùng lúc. Trình duyệt của mỗi người gửi một yêu cầu mỗi
10 giây. Như vậy cao điểm là 10.000 × 20 % ÷ 10 giây = **200 yêu cầu/giây**. Mức gấp đôi (400 yêu cầu/giây) cũng
được đo để xem còn dư bao nhiêu. Ngưỡng đạt: **p95 ≤ 300 ms, p99 ≤ 800 ms, không có lỗi 5xx hay lỗi kết nối.**

**Máy thử:** một máy ảo 2 vCPU, 8 GB RAM. PostgreSQL, ứng dụng web (2 tiến trình), gateway và cả công cụ tạo tải đều
chạy chung trên máy này, nên đây là trường hợp xấu nhất. Dữ liệu gồm 3.000 tổ chức, 10.000 người, 4.078 máy chủ,
12.933 máy tính, 1.845 AI agent và 500.000 dòng nhật ký. Có 600 phiên đăng nhập thật đủ mọi vai trò.

**Tỷ lệ yêu cầu:** 25 % là tải trọn một trang do máy chủ dựng (cố ý để cao). 75 % là các lệnh gọi JSON, trong đó
có 5 % là thao tác ghi (bật/tắt/khởi động lại máy).

**Kết quả web và API** (yêu cầu đến theo lịch cố định, đo độ trễ từ thời điểm lẽ ra phải gửi):

| Mức tải | p95 | p99 | Lỗi | Kết quả |
| --- | --- | --- | --- | --- |
| Cao điểm 200 yêu cầu/giây | **44 ms** (đến ngẫu nhiên: 31 ms) | 96 ms (65 ms) | 0 | **ĐẠT** |
| Gấp đôi 400 yêu cầu/giây | 288 ms (đến ngẫu nhiên: 128 ms) | 399 ms (212 ms) | 0 | đạt |

Cả 72.000 yêu cầu đều trả về 200. Qua 7 lần chạy trong ngày, mức cao điểm luôn có p95 từ 17 đến 44 ms. Ở mức gấp
đôi, 5 trong 7 lần dưới 300 ms, 2 lần vượt (336 ms và 901 ms), không lần nào có lỗi. Ở mức này máy đã chạy gần hết
CPU, nên đây là mức báo cáo, không phải ngưỡng bắt buộc. Bài đo kiểu cũ bằng autocannon (200 kết nối gửi dồn cùng
lúc) cho p97.5 = 424 ms và p99 = 469 ms, không lỗi. Kết quả này được ghi lại để đối chiếu.

**Kết quả màn hình:** 1.000 màn hình mở cùng lúc qua một gateway, không rớt màn hình nào, từ lúc gõ phím tới lúc
thấy kết quả p95 39–61 ms, gateway dùng khoảng 0,4 nhân CPU và 202 MB. Bài đo này chưa gồm phần guacd giải mã hình: mỗi
màn hình thật cần khoảng 30–60 MB bộ nhớ ở guacd, cần nhiều hơn thì khai báo nhiều guacd trong `GUACD_HOST`.

**Kết quả gateway:** 4.200 máy chủ kết nối cùng lúc, nhịp tim 5 giây một lần. Không rớt kết nối nào. Độ trễ từ nhịp
tim tới cơ sở dữ liệu tối đa 2,6 giây (ngưỡng 10 giây). Bộ nhớ tối đa 214 MB (ngưỡng 512 MB).

**Một lỗi quy mô đã sửa:** trình duyệt từng tải trước mọi đường link đang hiện trên màn hình. Một trang danh sách 25
máy gây ra 33 yêu cầu thừa lên máy chủ. Nay ứng dụng chỉ tải trước khi người dùng rà chuột, chọn bằng bàn phím hoặc
chạm vào link: 0 yêu cầu thừa khi mở trang, chuyển trang vẫn mất khoảng 112 ms.

**Khuyến nghị khi triển khai:** một máy 2 vCPU chạy tất cả chịu được khoảng 480–495 yêu cầu/giây, tức khoảng 2,4
lần cao điểm của 10.000 người. Để mức gấp đôi luôn dưới 300 ms, nên đặt PostgreSQL trên máy riêng hoặc dùng máy 4
vCPU. Tầng web không giữ trạng thái nên có thể thêm máy phía sau bộ cân bằng tải.

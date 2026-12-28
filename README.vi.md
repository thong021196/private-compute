# Private Compute

**Máy tính riêng, chạy trên máy chủ của chính doanh nghiệp, cho con người và AI agent.**

[English](README.md)

Doanh nghiệp kết nối máy chủ của mình (VPS hoặc máy chủ Ubuntu, Windows Server có Hyper-V, hoặc Linux có Proxmox VE). Private Compute biến
chúng thành mỗi nhân viên một máy tính riêng, mỗi AI agent một máy tính riêng. Ai cũng mở máy của mình từ bất kỳ
trình duyệt nào. Máy và dữ liệu nằm trên phần cứng của công ty, nhật ký hoạt động ghi lại đầy đủ ai đã làm gì.

![Trang tổng quan quản trị](docs/screenshots/overview-vi.png)

## Sản phẩm làm gì

| Dành cho | Nhận được gì |
| --- | --- |
| **Chủ sở hữu và quản trị viên** (`/app`) | Kết nối máy chủ bằng một dòng lệnh. Tạo máy cho một người, một nhóm, máy dùng chung hoặc cho AI agent, có kiểm tra dung lượng máy chủ và theo dõi tiến độ. Mời người vào và cho người nghỉ việc (máy, AI agent, phiên đăng nhập xử lý trong một trình hướng dẫn, có Hoàn tác). Quản lý mẫu máy, sao lưu và khôi phục (một tệp hoặc cả máy), chính sách, SSO/SCIM, thanh toán. Tìm mọi thứ bằng ⌘K. |
| **Nhân viên hỗ trợ** | Xem trạng thái máy, khởi động lại máy, và xem màn hình của nhân viên **chỉ khi nhân viên đó đồng ý**. |
| **Nhân viên** (`/me`) | Mở máy của mình trên trình duyệt hoặc ứng dụng cài được. Thêm máy tính văn phòng của mình. Gắn AI agent vào máy của mình để làm việc 24/7, rồi xem, tạm dừng, giành quyền điều khiển hoặc dừng hẳn. |
| **AI agent** (MCP) | Làm việc trên máy riêng của nó qua cổng MCP, chỉ trong phạm vi quyền con người đã cấp. Mọi lệnh đều được kiểm tra và ghi nhật ký. |
| **Đơn vị vận hành nền tảng** (`/ops`) | Sức khỏe toàn hệ thống và danh sách tổ chức. Không có quyền xem màn hình hay tệp của khách hàng. |

Không có hàng chờ duyệt nào. Bước đồng ý duy nhất là nhân viên chấp nhận yêu cầu xem màn hình trên máy của mình.
Đăng nhập luôn có hai bước: passkey, ứng dụng xác thực hoặc SSO, kèm mã khôi phục.

Giao diện song ngữ đầy đủ (tiếng Việt và tiếng Anh), theo ngôn ngữ thiết kế Vercel/Geist: đơn sắc, màu chỉ dùng cho
trạng thái, mỗi màn hình một nút chính, trang đối tượng có thuộc tính và liên kết. Dùng tốt ở màn hình rộng 390 px
và chỉ với bàn phím.

## Kiến trúc

```
 Trình duyệt / ứng dụng ──HTTPS──▶  web (Next.js 16: giao diện + REST /api/v1)  ──┐
                                                                              ├──▶ PostgreSQL 16
 AI agent ──MCP (Streamable HTTP)──▶  gateway (Fastify 5)  ─────────────────────┘
 Màn hình trong trình duyệt ──WebSocket──▶ gateway ⇄ guacd
                                         ▲
 pc-host trên máy chủ hoặc PC văn phòng ──WebSocket (chỉ gọi ra: điều khiển và màn hình)──┘
     driver: máy chủ Ubuntu (Incus) · Hyper-V (PowerShell) · Proxmox VE (REST API) · chính PC này (bộ cài Windows, hoặc Ubuntu) · mock
```

| Thư mục | Vai trò |
| --- | --- |
| `packages/core` | Nghiệp vụ, lược đồ Drizzle và migration, cách ly tổ chức, phân quyền, nhật ký, hàng đợi việc, SSO/SCIM, thanh toán |
| `packages/protocol` | Lược đồ Zod cho giao thức host agent và công cụ MCP |
| `packages/i18n` | Bộ chữ tiếng Anh và tiếng Việt (có kiểm tra đủ cặp) |
| `apps/web` | Giao diện Next.js App Router, REST API, máy chủ cụm cho production (`server.mjs`) |
| `apps/gateway` | Trung tâm WebSocket cho host agent, cổng MCP, kênh màn hình, điều phối việc, bảo trì, bộ cài |
| `apps/host-agent` | `pc-host`: dòng lệnh và dịch vụ chạy trên từng máy chủ ảo hóa |
| `tests/load`, `tests/e2e` | Dữ liệu quy mô lớn và thử tải; bộ kiểm thử đầu-cuối trên Chrome thật |
| `deploy/` | Dockerfile, Docker Compose và bộ cài host agent |

Chi tiết: [docs/architecture.md](docs/architecture.md) và [docs/security.md](docs/security.md) (tiếng Anh).

## Chạy trên máy

Cần: Node.js 22 trở lên, PostgreSQL 16 (bản cài để `scripts/db.sh` dùng, hoặc một máy chủ PostgreSQL 16 bất kỳ),
và Google Chrome để chạy kiểm thử đầu-cuối.

```sh
npm ci
npm run db:start                     # PostgreSQL 16 ở 127.0.0.1:54329 (dữ liệu trong .pgdata)
npm run db:migrate
npm run seed:demo -w @pc/core        # công ty mẫu "Minh An" + một tài khoản vận hành
npm run build
npm run dev -w @pc/gateway &         # gateway ở cổng 4000
npm run dev -w @pc/web               # web ở http://localhost:3000
```

Đăng nhập bằng `minh@minhan.vn` (chủ sở hữu). Tài khoản mẫu khác: `hoang@` (quản trị), `khoa@` (hỗ trợ), `lan@`,
`thu@`, `nam@`, `ha@` (nhân viên), đều là `@minhan.vn`, và `ops@privatecompute.example` (vận hành). Ngoài môi trường
production, mã gửi qua email được lưu trong bảng outbox:

```sh
psql postgres://pc@127.0.0.1:54329/pc -Atc "select meta->>'code' from outbox order by created_at desc limit 1"
```

Bước thứ hai dùng khóa TOTP mẫu `PCDEMOMINHANTOTPSECRETKEYABCDEFG`: thêm khóa này vào ứng dụng xác thực bất kỳ.

Để thử kết nối máy chủ khi chưa có phần cứng thật, chạy host agent với trình ảo hóa giả lập (mock). Trong ứng dụng,
chọn **Kết nối máy chủ** để lấy mã đăng ký, rồi chạy:

```sh
npm run dev -w @pc/host-agent -- register --server http://localhost:4000 --code PCR-XXXX-XXXX-XXXX \
  --platform mock --config /tmp/pc-host.json --data-dir /tmp/pc-host-data
npm run dev -w @pc/host-agent -- run --config /tmp/pc-host.json
```

## Triển khai

Xem [deploy/README.vi.md](deploy/README.vi.md): một lệnh cho máy chủ mới (HTTPS, sao lưu), Docker Compose,
reverse proxy có TLS, biến môi trường (`.env.example`), và bộ cài host agent cho Ubuntu và Proxmox
(`install-host-agent.sh`) và Windows Server/Hyper-V (`install-host-agent.ps1`).

Passkey cần ứng dụng chạy dưới một tên miền (hoặc `localhost`). Trình duyệt không chấp nhận địa chỉ IP làm định danh
WebAuthn; ứng dụng xác thực và SSO vẫn dùng được trong trường hợp đó.

## Kiểm thử và quy mô

```sh
bash scripts/ci.sh                   # kiểm tra kiểu, lint, kiểm thử đơn vị + tích hợp, build
bash scripts/ci.sh --e2e             # + mọi trang và luồng trên Chrome thật, tiếng Việt và tiếng Anh, màn hình máy tính và điện thoại
bash scripts/ci.sh --desktop         # + màn hình thật: "công ty khách" bị cô lập mạng, guacd và RDP thật, Chrome thật (Linux, root)
bash scripts/ci.sh --scale           # + thử tải 3.000 doanh nghiệp / 10.000 người dùng, 4.200 máy chủ và 1.000 màn hình đang mở
```

- Những gì được kiểm thử, và phần nào chạy với trình giả lập thay cho phần cứng thật: [docs/testing.md](docs/testing.md)
- Mô hình tải, phương pháp đo và số liệu (có tóm tắt tiếng Việt): [docs/scale-report.md](docs/scale-report.md)

## Giới hạn đã biết

- Chưa có máy chủ Proxmox VE hay Hyper-V thật để thử. Phần Proxmox đã chạy máy ảo thật đứng sau một bản thay thế nhỏ của
  Proxmox VE; Hyper-V được kiểm thử qua các lệnh nó sinh ra; chưa khởi động máy ảo Windows nào
  (xem [docs/testing.md](docs/testing.md)). Cần thử trên một máy chủ thật trước khi đưa vào dùng.
- Màn hình được kiểm thử với guacd thật và máy chủ RDP thật trên Linux. Bộ cài Windows được kiểm thử bằng Wine, chưa
  chạy trên Windows thật. Không dùng được Windows Home vì bản này không cho kết nối màn hình từ xa.
- `PrivateCompute-Setup.exe` chưa có chữ ký số cho tới khi bạn build bằng chứng thư ký mã của mình, nên Windows sẽ cảnh báo.
- Host agent không tự cập nhật: chạy lại bộ cài.
- SSO dùng OpenID Connect (Google, Microsoft Entra ID, mọi nhà cung cấp OIDC). Chưa có SAML và công tắc "bắt buộc SSO".
- Giá chưa chốt: trang chủ ghi chưa thu phí, mục Gói và thanh toán chỉ hiện số lượng đang dùng.
- Máy chủ Ubuntu cấp cho mỗi người một máy Ubuntu, không phải Windows. Các máy dùng chung phần lõi của máy chủ, nên mỗi máy chủ chỉ dành cho
  một công ty ([docs/security.md](docs/security.md)). Đã thử trên Ubuntu 24.04 thật trong QEMU, chưa thử trên VPS đi thuê.
- Máy ảo được sao lưu trên máy chủ của chính nó. File trên máy Ubuntu tự thêm và trên máy của máy chủ Ubuntu được sao lưu khi đã đặt `PC_BACKUP_REMOTE`; PC Windows chưa được sao lưu. AI agent chỉ dùng máy Ubuntu.
- Chạy được nhiều máy chủ sau bộ cân bằng tải (deploy/README.vi.md); database PostgreSQL và bộ cân bằng tải do bạn lo dự phòng.
  Màn hình đang mở trên máy chủ hỏng tự hiện lại sau khoảng 10 giây.
- Khôi phục một tệp trên Proxmox cần kho Proxmox Backup Server.

## Giấy phép

Độc quyền. Bảo lưu mọi quyền.

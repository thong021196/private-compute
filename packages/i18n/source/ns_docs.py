NS = 'docs'
# The public guide (/docs). Steps name the buttons people see, so keep them in step with the interface.
M = {
  'title': ('Documentation', 'Hướng dẫn sử dụng'),
  'lead': ('From an empty account to a computer your team can open in a browser.', 'Từ tài khoản trống đến chiếc máy cả công ty mở được trên trình duyệt.'),
  'toc': ('On this page', 'Trong trang này'),
  'start': {
    't': ('Create your organization', 'Tạo doanh nghiệp'),
    's1': ('Choose Create organization and enter your work email. A 6-digit code arrives by email and works for 10 minutes.', 'Bấm Tạo doanh nghiệp, nhập email công việc. Mã 6 số gửi về email, dùng được trong 10 phút.'),
    's2': ('Turn on two-step sign-in with a passkey (fingerprint or face) or an authenticator app.', 'Bật đăng nhập hai lớp bằng passkey (vân tay, khuôn mặt) hoặc ứng dụng xác thực.'),
    's3': ('Store the 10 recovery codes somewhere safe. They get you back in if you lose your phone.', 'Cất 10 mã khôi phục ở nơi an toàn. Mất điện thoại thì dùng mã này để vào lại.'),
    's4': ('Name the organization. You become its owner.', 'Đặt tên doanh nghiệp. Bạn là chủ sở hữu.'),
  },
  'pc': {
    't': ('Add a computer you already have', 'Thêm máy đang có'),
    'd': ('The quickest way to start. Works for a Windows 10 or 11 PC (Pro, Enterprise or Education) and for an Ubuntu 24.04 computer or VPS with at least 4 GB of memory.', 'Cách bắt đầu nhanh nhất. Dùng cho PC Windows 10 hoặc 11 (bản Pro, Enterprise, Education) và máy hoặc VPS Ubuntu 24.04 có từ 4 GB bộ nhớ.'),
    's1': ('Open Computers and choose Add a company computer. Pick who will use it.', 'Mở Máy tính, bấm Thêm máy tính công ty. Chọn người dùng máy.'),
    's2': ('Windows: download the installer on that PC and open it. Ubuntu: copy the command and run it on that computer as root.', 'Windows: tải file cài trên chính máy đó rồi mở. Ubuntu: chép lệnh rồi chạy trên máy đó bằng quyền root.'),
    's3': ('Ubuntu prints a user name and password once, at the end. Write them down: they open the desktop.', 'Ubuntu hiện tên đăng nhập và mật khẩu một lần ở cuối. Ghi lại để đăng nhập vào màn hình.'),
    's4': ('The computer appears by itself. Open it from My computers. No firewall port is opened.', 'Máy tự hiện ra. Mở từ mục Máy tính của tôi. Không mở cổng tường lửa nào.'),
  },
  'host': {
    't': ('Connect a server and provision computers', 'Kết nối máy chủ và cấp máy'),
    'd': ('For companies that want a computer for each person on one server. An empty VPS or server with Ubuntu 24.04 is shared out as Ubuntu computers: at least 6 GB of memory and 60 GB of free disk, without Docker or other services. Windows computers need a server with Hyper-V or Proxmox VE.', 'Dành cho công ty muốn một máy chủ chia ra mỗi người một máy. VPS hoặc máy chủ Ubuntu 24.04 còn trống được chia thành các máy Ubuntu: cần ít nhất 6 GB RAM và 60 GB ổ đĩa trống, không có Docker hay dịch vụ khác. Muốn máy Windows thì cần máy chủ có Hyper-V hoặc Proxmox VE.'),
    's1': ('Open Servers and choose Connect server. Pick the system and copy the command.', 'Mở Máy chủ, bấm Kết nối máy chủ. Chọn hệ điều hành rồi sao chép lệnh.'),
    's2': ('Run the command on the server as an administrator. The code works once, for 24 hours.', 'Chạy lệnh trên máy chủ bằng quyền quản trị. Mã dùng một lần, trong 24 giờ.'),
    's3': ('Open Computers and choose Provision computer. Pick the person, the template and the server.', 'Mở Máy tính, bấm Cấp máy tính. Chọn người, mẫu máy và máy chủ.'),
  },
  'people': {
    't': ('Invite people', 'Mời thành viên'),
    's1': ('Open People, choose Invite people and enter their emails. Invitations last 7 days.', 'Mở Thành viên, bấm Mời thành viên, nhập email. Lời mời có hạn 7 ngày.'),
    's2': ('Each person opens the link in the email, sets up two-step sign-in, then sees only their own computers.', 'Mỗi người mở link trong email, bật đăng nhập hai lớp, rồi chỉ thấy máy của mình.'),
    's3': ('When someone leaves, open their page to lock the account and decide what happens to their computers.', 'Khi có người nghỉ việc, mở trang của họ để khoá tài khoản và chọn cách xử lý máy.'),
  },
  'ai': {
    't': ('Give an AI agent a computer', 'Cho AI agent một máy'),
    's1': ('Open AI agents and choose Add AI agent. Pick where it runs and who is in charge.', 'Mở AI agent, bấm Thêm AI agent. Chọn nơi chạy và người phụ trách.'),
    's2': ('Choose the folders, apps and websites it may use.', 'Chọn thư mục, ứng dụng và trang web agent được dùng.'),
    's3': ('Paste the connection settings into your AI’s MCP configuration. The token is shown once.', 'Dán phần kết nối vào cấu hình MCP của AI. Token chỉ hiện một lần.'),
    's4': ('Stop all on the AI agents page stops every agent at once.', 'Nút Dừng tất cả ở trang AI agent dừng mọi agent cùng lúc.'),
  },
  'backup': {
    't': ('Backups', 'Sao lưu và khôi phục'),
    's1': ('Virtual computers on your servers are backed up every night. Set the time on the Backups page.', 'Máy ảo trên máy chủ của bạn được sao lưu mỗi đêm. Đặt giờ ở trang Sao lưu.'),
    's2': ('To restore, open the computer’s page and go to its backups. Take back one file or the whole computer.', 'Muốn lấy lại, mở trang của máy rồi vào phần sao lưu. Lấy được một file hoặc cả máy.'),
    's3': ('Windows PCs you add yourself are not backed up. Files on added Ubuntu computers are backed up only when the Backups page says so. Keep important files somewhere else too.', 'PC Windows tự thêm không được sao lưu. File trên máy Ubuntu tự thêm chỉ được sao lưu khi trang Sao lưu ghi như vậy. Hãy giữ thêm một bản file quan trọng ở nơi khác.'),
  },
  'help': {
    't': ('When something goes wrong', 'Khi gặp trục trặc'),
    'q1': ('The sign-in code doesn’t arrive', 'Không nhận được mã đăng nhập'),
    'a1': ('Check the spam folder, then request a new code. The three latest codes work until they expire.', 'Xem mục thư rác rồi gửi lại mã. Ba mã gần nhất đều dùng được cho đến khi hết hạn.'),
    'q2': ('I lost my phone', 'Mất điện thoại'),
    'a2': ('Sign in with a recovery code. No codes left? An admin can reset your sign-in from your page under People.', 'Đăng nhập bằng mã khôi phục. Hết mã thì nhờ quản trị đặt lại đăng nhập ở trang của bạn trong mục Thành viên.'),
    'q3': ('A computer shows as disconnected', 'Máy báo mất kết nối'),
    'a3': ('Make sure it is on, awake and online. It reconnects by itself.', 'Kiểm tra máy đang bật, không ngủ và có mạng. Máy sẽ tự kết nối lại.'),
    'q4': ('The connection code has expired', 'Mã kết nối đã hết hạn'),
    'a4': ('Open the same window again to get a new code, then run the new command.', 'Mở lại cửa sổ đó để lấy mã mới rồi chạy lệnh mới.'),
  },
}

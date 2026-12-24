NS = 'session'
M = {
  'screen': ('Desktop of {name}', 'Màn hình {name}'),
  'toolbar': ('Session controls', 'Thanh điều khiển phiên'),
  'good': ('Connected', 'Kết nối tốt'),
  'viewOnly': ('View only', 'Chỉ xem'),
  'connectingShort': ('Connecting', 'Đang kết nối'),
  'offShort': ('Disconnected', 'Đã ngắt'),
  'upload': ('Upload files to the computer', 'Tải file lên máy'),
  'cad': ('Send Ctrl+Alt+Del', 'Gửi Ctrl+Alt+Del'),
  'fullscreen': ('Full screen', 'Toàn màn hình'),
  'disconnect': ('Disconnect', 'Ngắt kết nối'),
  'opening': ('Opening {name}', 'Đang mở {name}'),
  'phase': ('Step {n} of 3 · {step}', 'Bước {n} trên 3 · {step}'),
  'phases': {
    'p1': ('checking access', 'kiểm tra quyền truy cập'),
    'p2': ('preparing the secure connection', 'chuẩn bị kết nối an toàn'),
    'p3': ('connecting to the computer', 'kết nối tới máy'),
  },
  'offT': ('Disconnected', 'Đã ngắt kết nối'),
  'offD': ('{name} is still running. Your work is right where you left it when you come back.', '{name} vẫn chạy. Việc đang làm còn nguyên khi bạn quay lại.'),
  'errorT': ('Couldn’t open the computer', 'Không mở được máy'),
  'resumeT': ('Connection lost. Reconnecting automatically…', 'Mất kết nối. Đang tự nối lại…'),
  'needConsentT': ('Waiting for the user’s consent', 'Cần người dùng đồng ý'),
  'tunnelError': ('The connection to the computer was lost.', 'Mất kết nối tới máy.'),
  'tunnelHelp': ('The secure connection to the computer couldn’t be established. The server may be offline or restarting. Try again in a moment.', 'Không thiết lập được kết nối an toàn tới máy. Máy chủ có thể đang mất kết nối hoặc khởi động lại. Thử lại sau ít phút.'),
  'reconnect': ('Reconnect', 'Kết nối lại'),
  'back': ('Back', 'Quay lại'),
  'beingViewed': ('{name} is viewing your screen, view only', '{name} đang xem màn hình, chỉ xem'),
  'beingControlled': ('{name} is controlling your computer', '{name} đang điều khiển máy của bạn'),
  'youView': ('You’re viewing with {name}’s consent. They see a banner.', 'Bạn đang xem với sự đồng ý của {name}. Họ thấy dải báo.'),
  'end': ('End', 'Kết thúc'),
  'drop': ('Drop files here', 'Kéo file vào đây'),
  'orPick': ('or click to choose', 'hoặc bấm để chọn'),
  'uploadNote': ('In Windows, files appear in This PC › Private Compute. Files you put in its Download folder are saved to this device. Company policy applies.', 'Trong Windows, file hiện ở This PC › Private Compute. File bạn chép vào thư mục Download ở đó sẽ được lưu về máy này. Theo chính sách công ty.'),
  'viewNote': ('View only, no control.', 'Chỉ xem, không điều khiển.'),
  'controlNote': ('They’ll be able to use your mouse and keyboard.', 'Họ dùng được chuột và bàn phím của bạn.'),
  'consentFine': ('You see a red banner the whole time and can end it at any time. This session is logged.', 'Bạn thấy dải báo đỏ suốt lúc được xem, và kết thúc được bất cứ lúc nào. Phiên này ghi vào nhật ký.'),
}

# Feature completion: embedded (live view) viewer states.
M['embedded'] = {
  'label': ('Live screen of {name}', 'Màn hình trực tiếp của {name}'),
  'connecting': ('Connecting to the live screen…', 'Đang kết nối màn hình trực tiếp…'),
  'ended': ('The live screen was closed.', 'Đã đóng màn hình trực tiếp.'),
}

# Reasons the gateway gives when a screen cannot open or was closed (apps/gateway/src/desktop.ts).
M['err'] = {
  'HOST_OFFLINE': ('This computer isn’t connected right now. Its server or the PC itself may be off or without internet.', 'Máy này đang không kết nối. Máy chủ hoặc chính máy đó có thể đang tắt hay mất mạng.'),
  'AGENT_OLD': ('The Private Compute software on that server needs an update before screens can open. Ask your admin.', 'Phần mềm Private Compute trên máy chủ đó cần cập nhật mới mở được màn hình. Hỏi quản trị.'),
  'DESKTOP_OFF': ('The computer is on, but its remote desktop doesn’t answer. Ask your admin to turn on Remote Desktop in Windows.', 'Máy đang bật nhưng phần điều khiển từ xa không trả lời. Nhờ quản trị bật Remote Desktop trong Windows.'),
  'NOT_READY': ('The computer is still starting. Try again in a minute.', 'Máy đang khởi động. Thử lại sau một phút.'),
  'TIMEOUT': ('The computer took too long to answer. Try again.', 'Máy trả lời quá lâu. Thử lại.'),
  'NOT_IN_USE': ('Nobody is using this computer right now, so there is no screen to watch. Try again when the person has it open.', 'Hiện không có ai mở máy này nên chưa có màn hình để xem. Thử lại khi người dùng đang mở máy.'),
  'ENDED': ('This session has ended.', 'Phiên này đã kết thúc.'),
  'SERVICE_DOWN': ('The connection was interrupted. Try again in a moment.', 'Kết nối bị gián đoạn. Thử lại sau ít phút.'),
  'BUSY': ('Someone signed in to this computer from another place, so this session was closed.', 'Có người vừa đăng nhập máy này từ nơi khác nên phiên này đã đóng.'),
}
M['cred'] = {
  'title': ('Sign in to {name}', 'Đăng nhập vào {name}'),
  'desc': ('Use the Windows account of that computer. Private Compute never stores this password.', 'Dùng tài khoản Windows của máy đó. Private Compute không lưu mật khẩu này.'),
  'user': ('Windows user name', 'Tên đăng nhập Windows'),
  'userHelp': ('Company account: DOMAIN\\name', 'Tài khoản công ty: DOMAIN\\tên'),
  'password': ('Password', 'Mật khẩu'),
  'wrong': ('That user name or password isn’t right, or this account may not sign in remotely.', 'Tên đăng nhập hoặc mật khẩu chưa đúng, hoặc tài khoản này không được phép đăng nhập từ xa.'),
  'submit': ('Sign in', 'Đăng nhập'),
}
M['downloaded'] = ('Saved {name} to this device', 'Đã lưu {name} về máy này')

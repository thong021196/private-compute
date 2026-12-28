/*
 * Windows service "pc-host" for office PCs: keeps `node pc-host.mjs run` running.
 * Restarts it with back-off, writes its output to %ProgramData%\PrivateCompute\pc-host.log (10 MB, one old copy),
 * and on stop asks it to finish ("stop" on stdin, PC_STOP_ON_STDIN=1) before ending it. The child lives in a job
 * object, so it can never outlive the service. No dependencies beyond kernel32/advapi32.
 */
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

#define NAME L"pc-host"
#define MAXP 1024
static SERVICE_STATUS_HANDLE g_handle;
static SERVICE_STATUS g_status;
static HANDLE g_stop;
static wchar_t g_dir[MAXP], g_log[MAXP];

static void report(DWORD state, DWORD wait_hint) {
  static DWORD check = 1;
  g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  g_status.dwCurrentState = state;
  g_status.dwControlsAccepted = state == SERVICE_RUNNING ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN : 0;
  g_status.dwWaitHint = wait_hint;
  g_status.dwCheckPoint = (state == SERVICE_RUNNING || state == SERVICE_STOPPED) ? 0 : check++;
  if (g_handle) SetServiceStatus(g_handle, &g_status);
}

static HANDLE open_log(void) {
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  WIN32_FILE_ATTRIBUTE_DATA fa;
  if (GetFileAttributesExW(g_log, GetFileExInfoStandard, &fa) && fa.nFileSizeLow > 10 * 1024 * 1024) {
    wchar_t old[MAXP + 4];
    _snwprintf(old, MAXP + 4, L"%ls.1", g_log);
    old[MAXP + 3] = 0;
    MoveFileExW(g_log, old, MOVEFILE_REPLACE_EXISTING);
  }
  return CreateFileW(g_log, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &sa, OPEN_ALWAYS,
                     FILE_ATTRIBUTE_NORMAL, NULL);
}

static void run_loop(void) {
  DWORD delay = 1000;
  SetEnvironmentVariableW(L"PC_STOP_ON_STDIN", L"1");
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION li;
  ZeroMemory(&li, sizeof li);
  li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (job) SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof li);

  while (WaitForSingleObject(g_stop, 0) != WAIT_OBJECT_0) {
    ULONGLONG started = GetTickCount64();
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    HANDLE in_r = NULL, in_w = NULL, log = open_log();
    PROCESS_INFORMATION pi;
    STARTUPINFOW si;
    wchar_t cmd[2 * MAXP + 32];
    ZeroMemory(&pi, sizeof pi);
    ZeroMemory(&si, sizeof si);
    CreatePipe(&in_r, &in_w, &sa, 0);
    SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
    si.cb = sizeof si;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r;
    si.hStdOutput = log;
    si.hStdError = log;
    _snwprintf(cmd, 2 * MAXP + 31, L"\"%ls\\node\\node.exe\" \"%ls\\pc-host.mjs\" run", g_dir, g_dir);
    cmd[2 * MAXP + 31] = 0;
    BOOL ok = CreateProcessW(NULL, cmd, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, g_dir, &si, &pi);
    CloseHandle(in_r);
    if (ok) {
      if (job) AssignProcessToJobObject(job, pi.hProcess);
      ResumeThread(pi.hThread);
      HANDLE w[2] = {g_stop, pi.hProcess};
      if (WaitForMultipleObjects(2, w, FALSE, INFINITE) == WAIT_OBJECT_0) {
        DWORD n;
        WriteFile(in_w, "stop\n", 5, &n, NULL);
        for (int i = 0; i < 25 && WaitForSingleObject(pi.hProcess, 1000) == WAIT_TIMEOUT; i++)
          report(SERVICE_STOP_PENDING, 5000);
        TerminateProcess(pi.hProcess, 1); /* no effect when it already ended */
      }
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
    }
    CloseHandle(in_w);
    if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
    if (GetTickCount64() - started > 60000) delay = 1000;
    WaitForSingleObject(g_stop, delay);
    delay = delay * 2 > 30000 ? 30000 : delay * 2;
  }
  if (job) CloseHandle(job);
}

static DWORD WINAPI on_control(DWORD c, DWORD type, LPVOID data, LPVOID ctx) {
  (void)type; (void)data; (void)ctx;
  if (c == SERVICE_CONTROL_STOP || c == SERVICE_CONTROL_SHUTDOWN) {
    report(SERVICE_STOP_PENDING, 30000);
    SetEvent(g_stop);
    return NO_ERROR;
  }
  return c == SERVICE_CONTROL_INTERROGATE ? NO_ERROR : ERROR_CALL_NOT_IMPLEMENTED;
}

static void WINAPI service_main(DWORD argc, LPWSTR *argv) {
  (void)argc; (void)argv;
  g_handle = RegisterServiceCtrlHandlerExW(NAME, on_control, NULL);
  report(SERVICE_START_PENDING, 3000);
  g_stop = CreateEventW(NULL, TRUE, FALSE, NULL);
  report(SERVICE_RUNNING, 0);
  run_loop();
  report(SERVICE_STOPPED, 0);
}

int wmain(void) {
  wchar_t data[MAXP];
  DWORD n = GetModuleFileNameW(NULL, g_dir, MAXP);
  if (n == 0 || n >= MAXP) return 1;
  wchar_t *slash = wcsrchr(g_dir, L'\\');
  if (slash) *slash = 0;
  n = GetEnvironmentVariableW(L"ProgramData", data, MAXP);
  if (n == 0 || n >= MAXP - 40) wcscpy(data, L"C:\\ProgramData");
  _snwprintf(g_log, MAXP - 1, L"%ls\\PrivateCompute\\pc-host.log", data);
  SERVICE_TABLE_ENTRYW table[] = {{(LPWSTR)NAME, service_main}, {NULL, NULL}};
  if (!StartServiceCtrlDispatcherW(table)) {
    fputs("This program is the compute.kong.ltd background service. Windows starts it by itself.\n", stderr);
    return 2;
  }
  return 0;
}

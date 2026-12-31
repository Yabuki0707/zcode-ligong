use std::path::Path;
use std::process::{Command, Stdio};

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::io::{self, Write};
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    struct JobObject(HANDLE);

    impl JobObject {
        fn create_kill_on_close() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                    u32::try_from(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()).unwrap_or(0),
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self(handle))
            }
        }

        fn assign(&self, child: &Child) -> bool {
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) != 0 }
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub fn prepare(cmd: &mut Command) {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    pub fn spawn_and_wait(mut cmd: Command) -> Result<i32, String> {
        let job = JobObject::create_kill_on_close();
        if job.is_none() {
            let _ = writeln!(
                io::stderr(),
                "[zcl-core] warning: failed to create Windows Job Object"
            );
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn child process: {e}"))?;
        if let Some(ref j) = job {
            if !j.assign(&child) {
                let _ = writeln!(
                    io::stderr(),
                    "[zcl-core] warning: failed to assign child process to Job Object"
                );
            }
        }
        let status = child
            .wait()
            .map_err(|e| format!("Failed waiting on child process: {e}"))?;
        drop(job);
        Ok(status.code().unwrap_or(1))
    }
}

#[cfg(unix)]
mod platform {
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::Command;
    use std::sync::atomic::{AtomicI32, Ordering};
    use std::time::Duration;

    static CHILD_PGID: AtomicI32 = AtomicI32::new(0);

    extern "C" fn forward_signal(sig: libc::c_int) {
        let pgid = CHILD_PGID.load(Ordering::Relaxed);
        if pgid > 0 {
            unsafe {
                libc::kill(-pgid, sig);
            }
        }
    }

    unsafe fn install_handler(sig: libc::c_int) {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = forward_signal as *const () as usize;
        sa.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut sa.sa_mask);
        libc::sigaction(sig, &sa, std::ptr::null_mut());
    }

    unsafe fn block_signals(set: &libc::sigset_t, prev: &mut libc::sigset_t) {
        libc::sigprocmask(libc::SIG_BLOCK, set, prev);
    }

    unsafe fn restore_signals(prev: &libc::sigset_t) {
        libc::sigprocmask(libc::SIG_SETMASK, prev, std::ptr::null_mut());
    }

    pub fn prepare(cmd: &mut Command) {
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    pub fn spawn_and_wait(mut cmd: Command) -> Result<i32, String> {
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn child process: {e}"))?;
        let pid = i32::try_from(child.id()).unwrap_or(0);
        unsafe {
            install_handler(libc::SIGTERM);
            install_handler(libc::SIGINT);
        }
        CHILD_PGID.store(pid, Ordering::Release);
        let status = child
            .wait()
            .map_err(|e| format!("Failed waiting on child process: {e}"))?;
        unsafe {
            let mut set: libc::sigset_t = std::mem::zeroed();
            let mut prev: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, libc::SIGTERM);
            libc::sigaddset(&mut set, libc::SIGINT);
            block_signals(&set, &mut prev);
            CHILD_PGID.store(0, Ordering::Release);
            if pid > 0 {
                libc::kill(-pid, libc::SIGTERM);
                std::thread::sleep(Duration::from_millis(100));
                if libc::kill(-pid, 0) == 0 {
                    libc::kill(-pid, libc::SIGKILL);
                }
            }
            restore_signals(&prev);
        }
        Ok(status
            .code()
            .or_else(|| status.signal().map(|s| 128 + s))
            .unwrap_or(1))
    }
}

pub fn run_supervised(cwd: Option<&str>, program: &str, args: &[String]) -> Result<i32, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if let Some(dir) = cwd {
        cmd.current_dir(Path::new(dir));
    }
    platform::prepare(&mut cmd);
    platform::spawn_and_wait(cmd)
}

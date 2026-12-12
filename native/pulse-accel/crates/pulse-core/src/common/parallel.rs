use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

pub const DEFAULT_MAX_WORKERS: usize = 8;

/// Maps `items` with `f`, using a bounded `std::thread::scope` pool when
/// `items.len() >= threshold` and more than one worker is available.
///
/// Output order matches input order. Stops dispatching further items as soon as
/// any worker returns `Err`.
pub fn try_parallel_map<T, R, E, F>(
    items: Vec<T>,
    threshold: usize,
    max_workers: usize,
    f: F,
) -> Result<Vec<R>, E>
where
    T: Send,
    R: Send,
    E: Send,
    F: Fn(T) -> Result<R, E> + Sync,
{
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let hw_workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let workers = hw_workers.min(max_workers).min(items.len());
    if items.len() < threshold || workers <= 1 {
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            out.push(f(item)?);
        }
        return Ok(out);
    }

    let len = items.len();
    let slots: Vec<Mutex<Option<T>>> = items.into_iter().map(|v| Mutex::new(Some(v))).collect();
    let results: Vec<Mutex<Option<R>>> = (0..len).map(|_| Mutex::new(None)).collect();
    let first_err: Mutex<Option<E>> = Mutex::new(None);
    let next_idx = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);

    let slots_ref = &slots;
    let results_ref = &results;
    let err_ref = &first_err;
    let next_ref = &next_idx;
    let failed_ref = &failed;
    let f_ref = &f;

    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(move || {
                loop {
                    if failed_ref.load(Ordering::Acquire) {
                        break;
                    }
                    let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= len {
                        break;
                    }
                    let item = slots_ref[idx]
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take();
                    let Some(item) = item else {
                        continue;
                    };
                    match f_ref(item) {
                        Ok(val) => {
                            *results_ref[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(val);
                        }
                        Err(err) => {
                            failed_ref.store(true, Ordering::Release);
                            let mut guard = err_ref.lock().unwrap_or_else(|e| e.into_inner());
                            if guard.is_none() {
                                *guard = Some(err);
                            }
                            break;
                        }
                    }
                }
            });
        }
    });

    if let Some(err) = first_err.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(err);
    }

    let mut out = Vec::with_capacity(len);
    for slot in results {
        if let Some(val) = slot.into_inner().unwrap_or_else(|e| e.into_inner()) {
            out.push(val);
        }
    }
    Ok(out)
}

/// Infallible variant of [`try_parallel_map`], preserving input order.
pub fn parallel_map<T, R, F>(items: Vec<T>, threshold: usize, max_workers: usize, f: F) -> Vec<R>
where
    T: Send,
    R: Send,
    F: Fn(T) -> R + Sync,
{
    match try_parallel_map(items, threshold, max_workers, |item| Ok::<R, ()>(f(item))) {
        Ok(out) => out,
        Err(()) => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_order_above_and_below_threshold() {
        let small = parallel_map(vec![1usize, 2, 3], 8, 4, |x| x * 10);
        assert_eq!(small, vec![10, 20, 30]);

        let large: Vec<usize> = (0..64).collect();
        let mapped = parallel_map(large, 8, 4, |x| x * x);
        let expected: Vec<usize> = (0..64).map(|x| x * x).collect();
        assert_eq!(mapped, expected);
    }

    #[test]
    fn short_circuits_on_error() {
        let items: Vec<usize> = (0..32).collect();
        let res = try_parallel_map(items, 4, 4, |x| {
            if x == 5 {
                Err("boom")
            } else {
                Ok(x)
            }
        });
        assert_eq!(res, Err("boom"));
    }
}

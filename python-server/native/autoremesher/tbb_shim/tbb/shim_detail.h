// Header-only stand-in for the slice of Intel TBB that AutoRemesher uses:
// tbb::blocked_range, tbb::parallel_for and tbb::parallel_sort. Nothing else
// from TBB is referenced by the core (mutex.h and combinable.h are included
// but no symbol from them is used).
//
// Why not link real TBB: the copy AutoRemesher bundles is TBB 2017, which
// predates Apple Silicon and needs CMake < 3.5 policies, and system oneTBB
// differs per platform (Homebrew, apt, nothing on Windows). Replacing it keeps
// the build to "a C++17 compiler + CMake" on all three desktop platforms and
// produces one self-contained executable with no TBB library to ship.
//
// Scheduling: each parallel_for hands out chunks from an atomic counter to
// up to hardware_concurrency() threads (dynamic, so a few large islands do not
// leave cores idle behind one long chunk). Nested calls run serially on the
// calling thread: the island loop already spreads islands across cores, and
// spawning threads per island inside it would oversubscribe the machine.
#ifndef AR_TBB_SHIM_DETAIL_H
#define AR_TBB_SHIM_DETAIL_H

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdlib>
#include <exception>
#include <mutex>
#include <thread>
#include <vector>

namespace tbb {

template <typename Value>
class blocked_range {
public:
    typedef Value const_iterator;
    typedef std::size_t size_type;

    blocked_range(Value begin, Value end, size_type grainsize = 1)
        : m_begin(begin)
        , m_end(end)
        , m_grainsize(grainsize ? grainsize : 1)
    {
    }
    const_iterator begin() const { return m_begin; }
    const_iterator end() const { return m_end; }
    size_type size() const { return m_end > m_begin ? size_type(m_end - m_begin) : 0; }
    bool empty() const { return !(m_begin < m_end); }
    size_type grainsize() const { return m_grainsize; }
    bool is_divisible() const { return size() > m_grainsize; }

private:
    Value m_begin;
    Value m_end;
    size_type m_grainsize;
};

namespace shim_detail {

    inline bool& insideParallelRegion()
    {
        static thread_local bool inside = false;
        return inside;
    }

    // AR_THREADS caps the worker count (useful to keep a batch run from
    // saturating the machine); 0 or unset means every hardware thread.
    inline unsigned workerCount()
    {
        static const unsigned count = [] {
            unsigned hw = std::thread::hardware_concurrency();
            if (hw == 0)
                hw = 1;
            if (const char* env = std::getenv("AR_THREADS")) {
                long requested = std::strtol(env, nullptr, 10);
                if (requested > 0 && (unsigned long)requested < hw)
                    hw = (unsigned)requested;
            }
            return hw;
        }();
        return count;
    }

    class RegionGuard {
    public:
        RegionGuard()
            : m_previous(insideParallelRegion())
        {
            insideParallelRegion() = true;
        }
        ~RegionGuard() { insideParallelRegion() = m_previous; }

    private:
        bool m_previous;
    };

} // namespace shim_detail

template <typename Value, typename Body>
void parallel_for(const blocked_range<Value>& range, const Body& body)
{
    const std::size_t total = range.size();
    if (total == 0)
        return;
    const unsigned workers = (unsigned)std::min<std::size_t>(shim_detail::workerCount(), total);
    if (workers <= 1 || shim_detail::insideParallelRegion()) {
        body(range);
        return;
    }

    // ~8 chunks per worker balances uneven work without paying an atomic per element.
    const std::size_t chunk = std::max<std::size_t>(range.grainsize(), total / (std::size_t(workers) * 8));
    std::atomic<std::size_t> next(0);
    std::exception_ptr failure;
    std::mutex failureMutex;

    auto work = [&]() {
        shim_detail::RegionGuard guard;
        try {
            for (;;) {
                const std::size_t offset = next.fetch_add(chunk);
                if (offset >= total)
                    break;
                const std::size_t stop = std::min(total, offset + chunk);
                body(blocked_range<Value>(Value(range.begin() + offset), Value(range.begin() + stop), range.grainsize()));
            }
        } catch (...) {
            std::lock_guard<std::mutex> lock(failureMutex);
            if (!failure)
                failure = std::current_exception();
            next.store(total);
        }
    };

    std::vector<std::thread> threads;
    threads.reserve(workers - 1);
    for (unsigned i = 1; i < workers; ++i)
        threads.emplace_back(work);
    work();
    for (auto& thread : threads)
        thread.join();
    if (failure)
        std::rethrow_exception(failure);
}

template <typename Iterator>
void parallel_sort(Iterator begin, Iterator end)
{
    std::sort(begin, end);
}

template <typename Iterator, typename Compare>
void parallel_sort(Iterator begin, Iterator end, const Compare& compare)
{
    std::sort(begin, end, compare);
}

} // namespace tbb

#endif

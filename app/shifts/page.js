/* Hallmark · route: staff shifts · structure: plum header, tab row, bordered sections
 * Brand v2 (Thai Twist Modern): plum / charcoal / cream, zero icons
 */
"use client";
import { useEffect, useRef, useState } from "react";
import { format, startOfWeek, startOfMonth, endOfMonth, addDays, min as minDate, max as maxDate } from "date-fns";
import liff from "@line/liff";
import { supabase } from "../../lib/supabaseClient";
import { useRealtimeSync } from "../../lib/useRealtimeSync";
import MyShifts from "./MyShifts";
import Marketplace from "./Marketplace";
import TeamSchedule from "./TeamSchedule";
import NavigationDock from "../_components/NavigationDock";

export default function ShiftsPage() {
  const [currentUser, setCurrentUser] = useState(null);
  const [isAdminSession, setIsAdminSession] = useState(false);
  const [loading, setLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);

  const [employees, setEmployees] = useState([]);
  const [shifts, setShifts] = useState([]);
  const [schedules, setSchedules] = useState({});
  const [overrides, setOverrides] = useState([]);
  const [leaveRequests, setLeaveRequests] = useState([]);
  const [myRequests, setMyRequests] = useState([]);
  const [poolRequests, setPoolRequests] = useState([]);

  const [activeTab, setActiveTab] = useState("my-shifts");

  const [allRequests, setAllRequests] = useState([]);
  const refreshTimerRef = useRef(null);

  const LIFF_ID = process.env.NEXT_PUBLIC_LIFF_ID;

  // Roster window the tabs can show (none of them navigates): MyShifts + the swap modal =
  // this month, TeamSchedule = this week (Mon–Sun), Marketplace = pool requests (dated in
  // this month, a little beyond at most). Window: from the start of the previous week (or
  // the 1st, if earlier) to 14 days past the later of month end / week end. Kept tight on
  // purpose: PostgREST returns at most 1000 rows per request.
  const rosterRange = () => {
    const today = new Date();
    const weekStart = startOfWeek(today, { weekStartsOn: 1 });
    const from = minDate([startOfMonth(today), addDays(weekStart, -7)]);
    const to = addDays(maxDate([endOfMonth(today), addDays(weekStart, 6)]), 14);
    return { from: format(from, "yyyy-MM-dd"), to: format(to, "yyyy-MM-dd") };
  };

  const fetchData = async (isInitial = false) => {
    if (isInitial) setLoading(true);
    else setIsSyncing(true);

    try {
      // 1. Fetch Master Data
      const { data: empData } = await supabase.from("employees").select("*").eq("is_active", true);
      const { data: shiftData } = await supabase.from("shifts").select("*");
      const { data: schedData } = await supabase.from("employee_schedules").select("*");

      // 2. Fetch Transactional Data
      const { from, to } = rosterRange();
      const { data: ovData } = await supabase
        .from("roster_transactions")
        .select("id, employee_id, date, slot_type, shift_id, is_off, custom_start_time, custom_end_time, status")
        .gte("date", from)
        .lte("date", to);
      const { data: reqData } = await supabase.from("shift_swap_requests").select(
        "*, requester:employees!requester_id(name, nickname, position), peer:employees!target_peer_id(name, nickname), shift:shifts!old_shift_id(name, start_time, end_time)"
      );
      const { data: leaveData } = await supabase
        .from("leave_requests")
        .select(`
          *,
          employee:employees!employee_id(id, name, nickname, position),
          replacement_employee:employees!replacement_employee_id(id, name, nickname, position)
        `)
        .neq("status", "rejected");

      const schedMap = {};
      schedData?.forEach((s) => {
        if (!schedMap[s.employee_id]) schedMap[s.employee_id] = {};
        schedMap[s.employee_id][s.day_of_week] = s;
      });

      setEmployees(empData || []);
      setShifts(shiftData || []);
      setSchedules(schedMap);
      setOverrides(ovData || []);
      setLeaveRequests(leaveData || []);
      setAllRequests(reqData || []);
      setPoolRequests(reqData?.filter((r) => r.status === "PENDING_PEER" && !r.target_peer_id) || []);

      if (empData && empData.length > 0) {
        let resolvedEmp = currentUser;
        let adminAuthed = isAdminSession;

        if (!adminAuthed) {
          try {
            const { data: sessionData } = await supabase.auth.getSession();
            if (sessionData?.session?.user) {
              adminAuthed = true;
              setIsAdminSession(true);
            }
          } catch (e) {}
        }

        if (!resolvedEmp) {
          try {
            if (typeof liff !== "undefined" && liff.isLoggedIn && liff.isLoggedIn()) {
              let lineUid = null;
              try {
                const prof = await liff.getProfile();
                lineUid = prof?.userId;
              } catch (profErr) {
                const decoded = liff.getDecodedIDToken?.();
                lineUid = decoded?.sub;
              }
              if (lineUid) {
                const matched = empData.find(
                  (e) =>
                    (e.line_bot_id && e.line_bot_id === lineUid) ||
                    (e.line_user_id && e.line_user_id === lineUid)
                );
                if (matched) resolvedEmp = matched;
              }
            }
          } catch (e) {
            console.warn("LIFF Profile lookup skipped:", e);
          }

          if (!resolvedEmp && adminAuthed) {
            resolvedEmp = empData[0];
          }
        }

        if (resolvedEmp) {
          setCurrentUser(resolvedEmp);
          setMyRequests(
            reqData?.filter(
              (r) => String(r.requester_id) === String(resolvedEmp.id) || String(r.target_peer_id) === String(resolvedEmp.id)
            ) || []
          );
        } else {
          setCurrentUser(null);
          setMyRequests([]);
        }
      }
    } catch (err) {
      console.error("Error fetching shifts data:", err);
    }

    setLoading(false);
    setIsSyncing(false);
  };

  useEffect(() => {
    const init = async () => {
      try {
        if (typeof liff !== "undefined" && LIFF_ID) {
          await liff.init({ liffId: LIFF_ID });
        }
      } catch (err) {
        console.warn("LIFF init warning:", err);
      }
      fetchData(true);
    };
    init();
  }, [LIFF_ID]);

  // Debounce realtime bursts (a bulk roster save fires one event per row).
  useRealtimeSync(["roster_transactions", "shift_swap_requests", "leave_requests"], () => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      fetchData(false);
    }, 500);
  });

  useEffect(() => () => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
  }, []);

  const handleUserSwitch = (e) => {
    const user = employees.find((emp) => String(emp.id) === String(e.target.value));
    if (user) {
      setCurrentUser(user);
      try {
        localStorage.setItem("demo_user_id", user.id);
      } catch (e) {}
      setMyRequests(
        allRequests.filter(
          (r) => String(r.requester_id) === String(user.id) || String(r.target_peer_id) === String(user.id)
        ) || []
      );
    }
  };

  const handleLogin = () => {
    if (typeof liff !== "undefined" && liff.login) {
      liff.login();
    } else {
      window.location.href = "https://liff.line.me/2008567449-W868y8RY";
    }
  };

  const tabs = [
    { id: "my-shifts", label: "กะของฉัน" },
    { id: "marketplace", label: "แลกกะ", count: poolRequests.length },
    { id: "team", label: "ตารางทีม" }
  ];

  // Arrow keys move between tabs (WAI-ARIA tabs pattern, automatic activation)
  const onTabKeyDown = (e) => {
    const idx = tabs.findIndex((t) => t.id === activeTab);
    let next = -1;
    if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    setActiveTab(tabs[next].id);
    document.getElementById(`shifts-tab-${tabs[next].id}`)?.focus();
  };

  if (loading) {
    return (
      <div className="brand-v2 min-h-screen flex items-center justify-center px-4">
        <p role="status" className="text-base text-neutral">กำลังโหลดตารางงาน…</p>
      </div>
    );
  }

  const userLabel = currentUser
    ? currentUser.nickname
      ? `${currentUser.nickname} (${currentUser.name})`
      : currentUser.name
    : null;

  return (
    <div className="brand-v2 min-h-screen safe-bottom-dock">
      {/* Header: plum bar */}
      <header className="bg-plum text-cream border-b border-plum-3">
        <div className="max-w-3xl mx-auto px-4 flex items-stretch">
          <div className="flex-1 min-w-0 py-3 pr-4">
            <h1 className="font-head text-2xl">ตารางงาน</h1>
            <p className="text-sm text-on-plum-2 break-words" aria-live="polite">
              {isSyncing
                ? "กำลังอัปเดต…"
                : userLabel
                  ? userLabel
                  : "ยังไม่ได้เข้าสู่ระบบ"}
            </p>
          </div>
          {!currentUser && !isAdminSession && (
            <div className="border-l border-plum-3 pl-4 py-3 flex items-center">
              <button
                type="button"
                onClick={handleLogin}
                className="min-h-12 px-4 bg-plum-2 hover:bg-plum-3 text-cream border border-plum-3 text-base font-semibold transition-colors duration-150"
              >
                เข้าสู่ระบบด้วย LINE
              </button>
            </div>
          )}
        </div>

        {isAdminSession && (
          <div className="border-t border-plum-3">
            <label className="max-w-3xl mx-auto px-4 py-2 flex items-center gap-3">
              <span className="shrink-0 text-sm text-on-plum-2">มุมมองแอดมิน</span>
              <select
                className="flex-1 min-w-0 min-h-12 px-3 bg-plum-2 text-cream border border-plum-3 text-base cursor-pointer"
                value={currentUser?.id || ""}
                onChange={handleUserSwitch}
              >
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.nickname ? `${e.nickname} (${e.name})` : e.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </header>

      <div className="max-w-3xl mx-auto px-4 pt-4">
        {/* Tabs: one bordered row of three cells */}
        <div
          role="tablist"
          aria-label="ตารางงาน"
          onKeyDown={onTabKeyDown}
          className="grid grid-cols-3 gap-px bg-rule border border-rule"
        >
          {tabs.map((t) => {
            const selected = activeTab === t.id;
            return (
              <button
                key={t.id}
                id={`shifts-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="shifts-tabpanel"
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveTab(t.id)}
                className={`min-h-12 px-2 text-base transition-colors duration-150 ${
                  selected ? "bg-charcoal text-cream font-semibold" : "bg-cream text-charcoal hover:bg-paper-2"
                }`}
              >
                {t.label}
                {t.count > 0 && <span className="font-num text-sm"> ({t.count})</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* Content Area */}
      <main
        id="shifts-tabpanel"
        role="tabpanel"
        aria-labelledby={`shifts-tab-${activeTab}`}
        className="max-w-3xl mx-auto px-4 py-4 flex flex-col gap-4"
      >
        {activeTab === "my-shifts" && (
          <MyShifts
            currentUser={currentUser}
            employees={employees}
            schedules={schedules}
            shifts={shifts}
            overrides={overrides}
            requests={myRequests}
            leaveRequests={leaveRequests}
          />
        )}

        {activeTab === "marketplace" && (
          <Marketplace
            currentUser={currentUser}
            shifts={shifts}
            schedules={schedules}
            overrides={overrides}
            poolRequests={poolRequests}
            myRequests={myRequests}
            onRefresh={() => fetchData(false)}
          />
        )}

        {activeTab === "team" && (
          <TeamSchedule
            employees={employees}
            schedules={schedules}
            shifts={shifts}
            overrides={overrides}
            leaveRequests={leaveRequests}
          />
        )}
      </main>

      <NavigationDock />
    </div>
  );
}

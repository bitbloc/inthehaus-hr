import { useState } from "react";
import { startOfMonth, endOfMonth, eachDayOfInterval, format, isToday } from "date-fns";
import { th } from "date-fns/locale";
import SwapRequestModal from "./SwapRequestModal";
import { getEffectiveDailyRoster } from "../../utils/roster_logic";
import { shiftColorClasses } from "../../utils/shiftCatalog";
import { leaveTypeTh, plainText } from "../admin/roster/_components/rosterHelpers";

export default function MyShifts({
  currentUser,
  employees,
  schedules,
  shifts,
  overrides,
  requests,
  leaveRequests = []
}) {
  const [selectedDate] = useState(new Date());
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalData, setModalData] = useState(null);

  const days = eachDayOfInterval({
    start: startOfMonth(selectedDate),
    end: endOfMonth(selectedDate)
  });

  const handleSwapClick = (dateStr, shift) => {
    setModalData({ date: dateStr, shift });
    setIsModalOpen(true);
  };

  if (!currentUser) {
    return (
      <p className="bg-cream border border-rule px-4 py-6 text-center text-base text-neutral">
        เข้าสู่ระบบด้วย LINE เพื่อดูกะของคุณ
      </p>
    );
  }

  // All items of one day for me (roster rows → weekly template; several slots possible)
  const dayInfo = (day) => {
    const dateStr = format(day, "yyyy-MM-dd");
    const items = getEffectiveDailyRoster([currentUser], schedules, overrides, shifts, dateStr)
      .filter((r) => String(r.employee.id) === String(currentUser.id));
    const myLeave = leaveRequests.find(
      (l) => String(l.employee_id) === String(currentUser.id) && l.leave_date === dateStr
    );
    return {
      dateStr,
      workItems: items.filter((r) => !r.is_off),
      noSchedule: items.length > 0 && items.every((r) => r.source === "NONE"),
      myLeave
    };
  };
  const monthInfo = days.map((day) => ({ day, ...dayInfo(day) }));

  const swapBtn = "shrink-0 min-h-12 px-4 border border-plum text-plum text-base font-semibold hover:bg-plum/10 transition-colors duration-150";

  return (
    <section className="bg-cream border border-rule" aria-labelledby="my-shifts-title">
      {/* Section header */}
      <div className="px-4 py-3 border-b border-rule flex items-baseline justify-between gap-3">
        <h2 id="my-shifts-title" className="font-head text-xl text-charcoal">กะของฉัน</h2>
        <span className="text-sm text-neutral">{format(selectedDate, "MMMM yyyy", { locale: th })}</span>
      </div>

      {/* Day list */}
      <ul className="divide-y divide-rule">
        {monthInfo.map(({ day, dateStr, workItems, noSchedule, myLeave }) => {
          // Pending swap for this day
          const pendingReq = requests.find(
            (r) => r.target_date === dateStr && r.status !== "REJECTED" && r.status !== "CANCELLED"
          );

          const isWork = workItems.length > 0;
          const isPast = day < new Date().setHours(0, 0, 0, 0);
          const hasLeave = !!myLeave;
          const today = isToday(day);

          return (
            <li
              key={dateStr}
              aria-current={today ? "date" : undefined}
              className={`flex items-stretch ${today ? "border-l-4 border-l-plum" : ""}`}
            >
              {/* Date cell */}
              <div
                className={`w-16 shrink-0 px-2 py-3 flex flex-col items-center justify-center border-r border-rule ${
                  today ? "bg-charcoal text-cream" : isPast ? "text-neutral" : "text-charcoal"
                }`}
              >
                <span className="text-sm">{format(day, "EEE", { locale: th })}</span>
                <span className="font-num text-xl">{format(day, "d")}</span>
                {today && <span className="text-xs">วันนี้</span>}
              </div>

              {/* Day content */}
              <div className="flex-1 min-w-0 px-4 py-3 flex flex-col gap-2">
                {isWork ? (
                  workItems.map((item, idx) => {
                    const c = shiftColorClasses(item.color);
                    const time = item.start_time && item.end_time ? `${item.start_time}–${item.end_time}` : "";
                    const name = plainText(item.shift_name);
                    const genericName = !!time && /^กะ\s/.test(name) && name.includes(time);
                    return (
                      <div key={idx} className="flex items-center gap-3">
                        <span className="shrink-0 p-0.5 bg-cream" aria-hidden="true">
                          <span className={`block w-4 h-4 border ${c.bg} ${c.border}`} />
                        </span>
                        <div className="flex-1 min-w-0">
                          {genericName ? (
                            <>
                              <p className="font-num text-base text-charcoal">{time}</p>
                              {name.replace(`กะ ${time}`, "").trim() && (
                                <p className="text-sm text-subtle">{name.replace(`กะ ${time}`, "").trim()}</p>
                              )}
                            </>
                          ) : (
                            <>
                              <p className="text-base font-semibold text-charcoal">{name}</p>
                              <p className={time ? "font-num text-sm text-subtle" : "text-sm text-subtle"}>
                                {time || "ยังไม่ระบุเวลา"}
                              </p>
                            </>
                          )}
                        </div>
                        {!isPast && !pendingReq && !hasLeave && workItems.length > 1 && (
                          <button type="button" onClick={() => handleSwapClick(dateStr, item)} className={swapBtn}>
                            ขอแลกกะ
                          </button>
                        )}
                      </div>
                    );
                  })
                ) : (
                  <p className="text-base text-subtle">
                    {hasLeave && myLeave.status === "approved"
                      ? "หยุด (ลาอนุมัติแล้ว)"
                      : noSchedule
                        ? "ยังไม่มีตาราง"
                        : "หยุด"}
                  </p>
                )}

                {hasLeave && (
                  <div className="flex flex-col gap-1">
                    <span
                      className={`self-start px-2 py-0.5 border text-sm ${
                        myLeave.status === "approved" ? "border-charcoal text-charcoal" : "border-plum text-plum font-semibold"
                      }`}
                    >
                      {leaveTypeTh(myLeave.leave_type)} · {myLeave.status === "approved" ? "อนุมัติแล้ว" : "รออนุมัติ"}
                    </span>
                    {myLeave.replacement_employee && (
                      <p className="text-sm text-neutral">
                        คนแทน{" "}
                        <span className="font-semibold text-charcoal">
                          {myLeave.replacement_employee.nickname || myLeave.replacement_employee.name}
                        </span>
                      </p>
                    )}
                  </div>
                )}

                {pendingReq && (
                  <p className="text-sm font-semibold text-plum">
                    ขอแลกกะอยู่ · {pendingReq.status === "PENDING_PEER" ? "รอเพื่อนตอบรับ" : "รอผู้จัดการอนุมัติ"}
                  </p>
                )}
              </div>

              {/* Action */}
              {!isPast && workItems.length === 1 && !pendingReq && !hasLeave && (
                <div className="shrink-0 pr-4 flex items-center">
                  <button type="button" onClick={() => handleSwapClick(dateStr, workItems[0])} className={swapBtn}>
                    ขอแลกกะ
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {monthInfo.every((d) => d.workItems.length === 0 && !d.myLeave) && (
        <p className="px-4 py-6 border-t border-rule text-center text-base text-neutral">
          ไม่มีกะงานหรือวันลาในเดือนนี้
        </p>
      )}

      {/* Swap Request Modal */}
      {isModalOpen && modalData && (
        <SwapRequestModal
          isOpen={isModalOpen}
          onClose={() => {
            setIsModalOpen(false);
            setModalData(null);
          }}
          currentUser={currentUser}
          shiftDate={modalData.date}
          shiftData={modalData.shift}
          employees={employees}
          schedules={schedules}
          overrides={overrides}
          shifts={shifts}
        />
      )}
    </section>
  );
}

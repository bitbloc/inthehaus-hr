import { format, startOfWeek, addDays, isSameDay } from "date-fns";
import { th } from "date-fns/locale";
import { getEffectiveDailyRoster } from "../../utils/roster_logic";
import { shiftColorClasses } from "../../utils/shiftCatalog";
import { leaveTypeTh, plainText } from "../admin/roster/_components/rosterHelpers";

export default function TeamSchedule({
  employees,
  schedules,
  overrides,
  shifts,
  leaveRequests = []
}) {
  const today = new Date();
  const startOfCurrentWeek = startOfWeek(today, { weekStartsOn: 1 }); // Monday start
  const weekDays = Array.from({ length: 7 }).map((_, i) => addDays(startOfCurrentWeek, i));

  // One entry per day; an employee can have several items (split / OT slots).
  // schedules = employee_schedules map, Sunday = 0 (template fallback).
  const weeklyRoster = weekDays.map((date) => ({
    date,
    roster: getEffectiveDailyRoster(employees, schedules, overrides, shifts, format(date, "yyyy-MM-dd"))
  }));

  const getPositionOrder = (position) => {
    const pos = (position || "").toLowerCase().trim();
    if (pos.includes("owner")) return 1;
    if (pos.includes("cook") || pos.includes("kitchen")) return 2;
    if (pos.includes("bar") || pos.includes("floor")) return 3;
    return 4;
  };

  const sortedEmployees = [...employees].sort((a, b) => {
    const orderA = getPositionOrder(a.position);
    const orderB = getPositionOrder(b.position);
    if (orderA !== orderB) return orderA - orderB;
    return (a.nickname || a.name || "").localeCompare(b.nickname || b.name || "", "th");
  });

  return (
    <section className="bg-cream border border-rule" aria-labelledby="team-schedule-title">
      {/* Section header */}
      <div className="px-4 py-3 border-b border-rule flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="team-schedule-title" className="font-head text-xl text-charcoal">ตารางทีม</h2>
        <span className="text-sm text-neutral">
          {format(startOfCurrentWeek, "d MMM", { locale: th })} – {format(addDays(startOfCurrentWeek, 6), "d MMM yyyy", { locale: th })}
        </span>
      </div>

      {/* Matrix: sticky first column, horizontal scroll */}
      <div className="overflow-x-auto custom-scrollbar">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-rule">
              <th scope="col" className="px-3 py-2 min-w-[7.5rem] sticky left-0 z-10 bg-paper-2 border-r border-rule text-sm font-semibold text-neutral">
                พนักงาน
              </th>
              {weekDays.map((day) => {
                const isTodayCol = isSameDay(day, today);
                return (
                  <th
                    key={day.toString()}
                    scope="col"
                    aria-current={isTodayCol ? "date" : undefined}
                    className={`px-2 py-2 min-w-[7rem] text-center border-r border-rule last:border-r-0 font-normal ${
                      isTodayCol ? "bg-charcoal text-cream" : "bg-paper-2 text-charcoal"
                    }`}
                  >
                    <span className="block text-sm">{format(day, "EEE", { locale: th })}</span>
                    <span className="block font-num text-base">{format(day, "d")}</span>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className="divide-y divide-rule">
            {sortedEmployees.map((emp) => (
              <tr key={emp.id}>
                <th scope="row" className="px-3 py-2 sticky left-0 z-10 bg-cream border-r border-rule text-left font-normal align-top">
                  <span className="block text-base font-semibold text-charcoal">{plainText(emp.nickname || emp.name)}</span>
                  {emp.position && <span className="block text-xs text-neutral">{emp.position}</span>}
                </th>
                {weekDays.map((day) => {
                  const dayStr = format(day, "yyyy-MM-dd");
                  const dayData = weeklyRoster.find((d) => isSameDay(d.date, day));
                  const items = (dayData?.roster || []).filter((r) => String(r.employee.id) === String(emp.id));
                  const workItems = items.filter((r) => !r.is_off);
                  const noSchedule = items.length > 0 && items.every((r) => r.source === "NONE");
                  const empLeave = leaveRequests.find(
                    (l) => String(l.employee_id) === String(emp.id) && l.leave_date === dayStr
                  );

                  return (
                    <td key={day.toString()} className="p-1 border-r border-rule last:border-r-0 align-top">
                      {empLeave && empLeave.status === "approved" ? (
                        <div className="px-2 py-1 border border-charcoal bg-cream text-charcoal text-center">
                          <span className="block text-sm font-semibold">{leaveTypeTh(empLeave.leave_type)}</span>
                          {empLeave.replacement_employee && (
                            <span className="block text-xs text-neutral">
                              แทน: {empLeave.replacement_employee.nickname || empLeave.replacement_employee.name}
                            </span>
                          )}
                        </div>
                      ) : workItems.length > 0 ? (
                        <div className="flex flex-col gap-1">
                          {workItems.map((item, idx) => {
                            const c = shiftColorClasses(item.color);
                            const time = item.start_time && item.end_time ? `${item.start_time}–${item.end_time}` : "";
                            const name = plainText(item.shift_name);
                            // A slot with no catalog shift is named "กะ HH:MM–HH:MM": show the time once.
                            const genericName = !!time && /^กะ\s/.test(name) && name.includes(time);
                            const rest = genericName ? name.replace(`กะ ${time}`, "").trim() : "";
                            return (
                              <div key={idx} className={`px-2 py-1 border text-center ${c.bg} ${c.text} ${c.border}`}>
                                {!genericName && <span className="block text-sm font-semibold break-words">{name}</span>}
                                {genericName && rest && <span className="block text-sm font-semibold">{rest}</span>}
                                <span className="block font-num text-xs whitespace-nowrap">{time || "-"}</span>
                              </div>
                            );
                          })}
                          {empLeave && empLeave.status === "pending" && (
                            <span className="block px-2 py-0.5 border border-plum text-plum text-xs font-semibold text-center">
                              ขอลา
                            </span>
                          )}
                        </div>
                      ) : noSchedule ? (
                        <div className="px-2 py-1 border border-dashed border-rule text-center text-xs text-neutral">
                          ยังไม่มีตาราง
                        </div>
                      ) : (
                        <div className="px-2 py-1 border border-rule bg-paper-2 text-center text-sm text-subtle">
                          หยุด
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>

          <tfoot>
            <tr className="border-t border-charcoal">
              <th scope="row" className="px-3 py-2 sticky left-0 z-10 bg-paper-2 border-r border-rule text-left text-sm font-semibold text-charcoal">
                รวมคนทำงาน
              </th>
              {weekDays.map((day) => {
                const dayData = weeklyRoster.find((d) => isSameDay(d.date, day));
                // employees with at least one working slot ('OFF' / no-schedule items don't count)
                const workingCount = new Set(
                  (dayData?.roster || []).filter((r) => !r.is_off).map((r) => String(r.employee.id))
                ).size;
                return (
                  <td
                    key={`total-${day.toString()}`}
                    className="px-2 py-2 bg-paper-2 text-center font-num text-base text-charcoal border-r border-rule last:border-r-0"
                  >
                    {workingCount > 0 ? `${workingCount}` : "-"}
                  </td>
                );
              })}
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

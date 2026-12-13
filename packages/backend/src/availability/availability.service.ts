import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  dayBoundsUtc,
  dayOfWeekOf,
  isPast,
  minutesToTime,
  timeToMinutes,
  todayKey,
  utcToZonedMinutes,
  zonedToUtc,
} from '@agendly/shared';
import type { CheckAvailabilityRequest, TimeSlotDto } from '@agendly/shared';
import { hasActiveAccess } from '../common/subscription-access';
import type { DayOfWeek, Service } from '../generated/prisma/client.js';

/** Sentinel employeeId for "cualquier disponible" searches. */
export const ANY_EMPLOYEE = 'any';

/** How far before a day to look for appointments whose buffer reaches into it. */
const BUFFER_LOOKBACK_MS = 24 * 60 * 60 * 1000;
@Injectable()
export class AvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Public slot search for the booking form. Resolves the tenant by slug,
   * validates that the service/employee belong to it and are active, and
   * supports employeeId = "any" (union across active employees offering
   * the service, each slot tagged with a concrete employeeId).
   */
  async getPublicSlots(
    params: CheckAvailabilityRequest,
  ): Promise<TimeSlotDto[]> {
    const { tenantSlug, serviceId, employeeId, date } = params;

    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
    });
    if (!tenant || !hasActiveAccess(tenant)) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const service = await this.prisma.service.findFirst({
      where: {
        id: serviceId,
        tenantId: tenant.id,
        deletedAt: null,
        isActive: true,
      },
    });
    if (!service) {
      throw new NotFoundException('Servicio no encontrado');
    }

    if (employeeId === ANY_EMPLOYEE) {
      return this.getSlotsForAnyEmployee(
        tenant.id,
        service,
        date,
        tenant.timezone,
      );
    }

    const employee = await this.prisma.employee.findFirst({
      where: {
        id: employeeId,
        tenantId: tenant.id,
        deletedAt: null,
        isActive: true,
      },
    });
    if (!employee) {
      throw new NotFoundException('Empleado no encontrado');
    }

    const slots = await this.getAvailableSlots({
      tenantId: tenant.id,
      employeeId,
      serviceId,
      date,
      serviceDurationMinutes: service.durationMinutes,
      bufferMinutes: service.bufferMinutes,
      timezone: tenant.timezone,
    });
    return slots.map((slot) => ({ ...slot, employeeId }));
  }

  /**
   * Union of slots across every active employee that offers the service.
   * When several employees share a start time, the first one found keeps it.
   */
  private async getSlotsForAnyEmployee(
    tenantId: string,
    service: Pick<Service, 'id' | 'durationMinutes' | 'bufferMinutes'>,
    date: string,
    timezone: string,
  ): Promise<TimeSlotDto[]> {
    const employees = await this.prisma.employee.findMany({
      where: {
        tenantId,
        deletedAt: null,
        isActive: true,
        services: { some: { serviceId: service.id } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const byStart = new Map<string, TimeSlotDto>();
    for (const employee of employees) {
      const slots = await this.getAvailableSlots({
        tenantId,
        employeeId: employee.id,
        serviceId: service.id,
        date,
        serviceDurationMinutes: service.durationMinutes,
        bufferMinutes: service.bufferMinutes,
        timezone,
      });
      for (const slot of slots) {
        if (!byStart.has(slot.start)) {
          byStart.set(slot.start, { ...slot, employeeId: employee.id });
        }
      }
    }

    return [...byStart.values()].sort((a, b) => a.start.localeCompare(b.start));
  }

  /**
   * Returns available time slots for a given employee on a given tenant-TZ date.
   * Considers: schedule, exceptions, existing appointments, service duration + buffer,
   * service availability windows, and (for today) already-past times.
   * Slot instants are UTC ISO strings with `Z`.
   *
   * `timezone` is REQUIRED (the tenant's IANA timezone): a silent default here
   * would hide a missed call site and compute slots on the wrong wall clock.
   */
  async getAvailableSlots(params: {
    tenantId: string;
    employeeId: string;
    date: string; // YYYY-MM-DD (tenant-TZ day)
    serviceDurationMinutes: number;
    bufferMinutes: number;
    timezone: string;
    serviceId?: string;
    /** Appointment being rescheduled: its current range must not block itself. */
    excludeAppointmentId?: string;
  }): Promise<TimeSlotDto[]> {
    const {
      tenantId,
      employeeId,
      date,
      serviceDurationMinutes,
      bufferMinutes,
      timezone,
      serviceId,
      excludeAppointmentId,
    } = params;

    const { start: dayStart, end: dayEnd } = dayBoundsUtc(date, timezone);
    const dayOfWeek = dayOfWeekOf(date) as DayOfWeek;

    // 1. Schedule exception for this date takes precedence over the weekly schedule.
    //    ScheduleException.date is @db.Date (a civil date): match it by the UTC
    //    midnight of the date key so the lookup is independent of the tenant TZ.
    const exception = await this.prisma.scheduleException.findUnique({
      where: {
        employeeId_date: {
          employeeId,
          date: new Date(`${date}T00:00:00.000Z`),
        },
      },
    });

    // 2. Existing CONFIRMED appointments whose occupied range (end + its
    //    buffer) overlaps the day. Prisma cannot filter on endTime +
    //    bufferMinutes, so fetch with a bounded lookback and filter below.
    //    Buffers longer than the lookback are still enforced by the DB
    //    constraint (appointment_no_overlap): worst case the booking gets a 409.
    const lookbackStart = new Date(dayStart.getTime() - BUFFER_LOOKBACK_MS);
    const appointments = await this.prisma.appointment.findMany({
      where: {
        tenantId,
        employeeId,
        startTime: { lt: dayEnd },
        endTime: { gt: lookbackStart },
        status: 'CONFIRMED',
        ...(excludeAppointmentId ? { id: { not: excludeAppointmentId } } : {}),
      },
      orderBy: { startTime: 'asc' },
    });

    const bookedSlots = appointments
      .map((appointment) => ({
        start: appointment.startTime,
        // Expand the occupied range before generateSlots clamps it to the day.
        end: new Date(
          appointment.endTime.getTime() +
            (appointment.bufferMinutes ?? 0) * 60_000,
        ),
      }))
      .filter((slot) => slot.end.getTime() > dayStart.getTime());

    let slots: TimeSlotDto[];

    if (exception) {
      // Day off (null times) or modified hours
      if (!exception.startTime || !exception.endTime) {
        return [];
      }
      slots = this.generateSlotsForBlocks(
        date,
        [{ startTime: exception.startTime, endTime: exception.endTime }],
        serviceDurationMinutes,
        bufferMinutes,
        bookedSlots,
        timezone,
      );
    } else {
      const schedules = await this.prisma.schedule.findMany({
        where: { employeeId, dayOfWeek, isActive: true },
        orderBy: { startTime: 'asc' },
      });

      if (schedules.length === 0) {
        return []; // Not working this day
      }

      slots = this.generateSlotsForBlocks(
        date,
        schedules.map((s) => ({ startTime: s.startTime, endTime: s.endTime })),
        serviceDurationMinutes,
        bufferMinutes,
        bookedSlots,
        timezone,
      );
    }

    // 3. Filter by service availability windows if configured
    if (serviceId) {
      const serviceAvail = await this.prisma.serviceAvailability.findMany({
        where: { serviceId, dayOfWeek },
      });
      if (serviceAvail.length > 0) {
        slots = slots.filter((slot) => {
          const slotMinutes = utcToZonedMinutes(slot.start, timezone);
          return serviceAvail.some((sa) => {
            if (!sa.startTime || !sa.endTime) return true;
            const from = timeToMinutes(sa.startTime);
            const to = timeToMinutes(sa.endTime);
            return slotMinutes >= from && slotMinutes < to;
          });
        });
      }
    }

    // 4. Never offer slots that already started (today only, in the tenant TZ)
    if (date === todayKey(timezone)) {
      slots = slots.filter((slot) => !isPast(slot.start));
    }

    return slots;
  }

  /**
   * Generates available time slots across multiple schedule blocks.
   */
  generateSlotsForBlocks(
    date: string,
    blocks: Array<{ startTime: string; endTime: string }>,
    durationMinutes: number,
    bufferMinutes: number,
    bookedSlots: Array<{ start: Date; end: Date }>,
    timezone: string,
  ): TimeSlotDto[] {
    const allSlots: TimeSlotDto[] = [];
    for (const block of blocks) {
      allSlots.push(
        ...this.generateSlots(
          date,
          block.startTime,
          block.endTime,
          durationMinutes,
          bufferMinutes,
          bookedSlots,
          timezone,
        ),
      );
    }
    return allSlots;
  }

  /**
   * Pure function that generates available time slots as UTC ISO instants.
   * Exposed for testing.
   */
  generateSlots(
    date: string,
    workStart: string, // HH:mm (tenant-TZ wall time)
    workEnd: string, // HH:mm
    durationMinutes: number,
    bufferMinutes: number,
    bookedSlots: Array<{ start: Date; end: Date }>,
    timezone: string,
  ): TimeSlotDto[] {
    const slots: TimeSlotDto[] = [];
    const totalMinutes = durationMinutes + bufferMinutes;

    const workStartMinutes = timeToMinutes(workStart);
    const workEndMinutes = timeToMinutes(workEnd);

    // Booked ranges, including appointment buffers, as minutes relative to the
    // tenant-TZ midnight of `date`, clamped so cross-midnight ranges block too.
    const dayStartMs = zonedToUtc(date, '00:00', timezone).getTime();
    const booked = bookedSlots.map((slot) => ({
      start: Math.max(0, (slot.start.getTime() - dayStartMs) / 60_000),
      end: Math.min(24 * 60, (slot.end.getTime() - dayStartMs) / 60_000),
    }));

    let cursor = workStartMinutes;

    while (cursor + durationMinutes <= workEndMinutes) {
      const slotEnd = cursor + durationMinutes;
      const occupiedEnd = slotEnd + bufferMinutes;

      const isOverlapping = booked.some(
        (b) => cursor < b.end && occupiedEnd > b.start,
      );

      if (!isOverlapping) {
        slots.push({
          start: zonedToUtc(
            date,
            minutesToTime(cursor),
            timezone,
          ).toISOString(),
          end: zonedToUtc(date, minutesToTime(slotEnd), timezone).toISOString(),
        });
      }

      cursor += totalMinutes;
    }

    return slots;
  }
}

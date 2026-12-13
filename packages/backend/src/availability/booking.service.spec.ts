import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { BookingService } from './booking.service';
import { AvailabilityService } from './availability.service';
import { zonedToUtc } from '@agendly/shared';
import { plainToInstance } from 'class-transformer';
import { CreateBookingDto } from './dto/create-booking.dto';
import type { CreateBookingDto as CreateBookingDtoType } from './dto/create-booking.dto';

const TENANT_ID = 'tenant-1';
const FUTURE_DATE = '2030-06-10';
const futureStart = zonedToUtc(FUTURE_DATE, '10:00');

function buildDto(
  overrides: Partial<CreateBookingDtoType> = {},
): CreateBookingDtoType {
  return {
    employeeId: 'emp-1',
    serviceId: 'svc-1',
    startTime: futureStart.toISOString(),
    clientName: 'Ana López',
    clientPhone: '5512345678',
    clientEmail: 'ana@example.com',
    ...overrides,
  } as CreateBookingDtoType;
}

/** Shape of a Postgres error raised through Prisma's pg driver adapter. */
function pgError(code: string): Error {
  return Object.assign(new Error('driver adapter error'), {
    cause: { kind: 'postgres', code, originalCode: code },
  });
}

describe('BookingService.createBooking', () => {
  let prisma: {
    service: { findFirst: jest.Mock };
    employee: { findFirst: jest.Mock };
    employeeService: { findFirst: jest.Mock };
    tenant: { findUnique: jest.Mock };
    appointment: { create: jest.Mock };
    privacyConsent: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let emailService: { sendBookingConfirmation: jest.Mock };
  let availabilityService: { getAvailableSlots: jest.Mock };
  let bookingService: BookingService;

  const serviceRow = {
    id: 'svc-1',
    tenantId: TENANT_ID,
    name: 'Corte',
    durationMinutes: 60,
    bufferMinutes: 0,
  };
  const employeeRow = { id: 'emp-1', tenantId: TENANT_ID, name: 'María' };
  const tenantRow = {
    id: TENANT_ID,
    name: 'Salón',
    slug: 'salon',
    timezone: 'America/Mexico_City',
  };
  const appointmentRow = {
    id: 'appt-1',
    employeeId: 'emp-1',
    serviceId: 'svc-1',
    clientName: 'Ana López',
    clientPhone: '5512345678',
    clientEmail: 'ana@example.com',
    startTime: futureStart,
    endTime: new Date(futureStart.getTime() + 60 * 60 * 1000),
    status: 'CONFIRMED',
    channel: 'WEB',
  };

  beforeEach(() => {
    prisma = {
      service: { findFirst: jest.fn().mockResolvedValue(serviceRow) },
      employee: { findFirst: jest.fn().mockResolvedValue(employeeRow) },
      employeeService: {
        findFirst: jest.fn().mockResolvedValue({ id: 'es-1' }),
      },
      tenant: {
        findUnique: jest.fn().mockResolvedValue(tenantRow),
      },
      appointment: {
        create: jest.fn().mockReturnValue(Promise.resolve(appointmentRow)),
      },
      privacyConsent: {
        create: jest.fn().mockReturnValue(Promise.resolve({})),
      },
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    emailService = {
      sendBookingConfirmation: jest.fn().mockResolvedValue(undefined),
    };
    availabilityService = {
      getAvailableSlots: jest.fn().mockResolvedValue([
        {
          start: futureStart.toISOString(),
          end: new Date(futureStart.getTime() + 60 * 60 * 1000).toISOString(),
        },
      ]),
    };

    bookingService = new BookingService(
      prisma as never,
      emailService as never,
      availabilityService as unknown as AvailabilityService,
      { manageUrl: (id: string) => `https://app.test/cita/${id}.sig` } as never,
    );
  });

  it('creates the booking and returns the real appointment id', async () => {
    const result = await bookingService.createBooking(TENANT_ID, buildDto());

    expect(result.id).toBe('appt-1');
    expect(result.startTime).toBe(futureStart.toISOString());
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.privacyConsent.create).toHaveBeenCalled();
  });

  it('persists the service buffer on the appointment', async () => {
    prisma.service.findFirst.mockResolvedValue({
      ...serviceRow,
      bufferMinutes: 15,
    });

    await bookingService.createBooking(TENANT_ID, buildDto());

    expect(prisma.appointment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ bufferMinutes: 15 }),
      }),
    );
  });

  it('persists the normalized E.164 phone on both the appointment and the consent', async () => {
    // A DTO built through class-transformer normalizes loose input; the service
    // then writes the SAME canonical value to Appointment AND PrivacyConsent.
    const dto = plainToInstance(CreateBookingDto, {
      employeeId: 'emp-1',
      serviceId: 'svc-1',
      startTime: futureStart.toISOString(),
      clientName: 'Ana López',
      clientPhone: '55 1234 5678',
      clientEmail: 'ana@example.com',
    });

    await bookingService.createBooking(TENANT_ID, dto);

    expect(prisma.appointment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientPhone: '+525512345678' }),
      }),
    );
    expect(prisma.privacyConsent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientPhone: '+525512345678' }),
      }),
    );
  });

  it('persists a normalized international phone on both the appointment and the consent', async () => {
    // A foreign number flows through the DTO as E.164 and is written verbatim
    // to Appointment AND PrivacyConsent.
    const dto = plainToInstance(CreateBookingDto, {
      employeeId: 'emp-1',
      serviceId: 'svc-1',
      startTime: futureStart.toISOString(),
      clientName: 'Ana López',
      clientPhone: '+1 415 555 1234',
      clientEmail: 'ana@example.com',
    });

    await bookingService.createBooking(TENANT_ID, dto);

    expect(prisma.appointment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientPhone: '+14155551234' }),
      }),
    );
    expect(prisma.privacyConsent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientPhone: '+14155551234' }),
      }),
    );
  });

  it('validates the slot against availability computed in the tenant timezone', async () => {
    // 23:30 on 2030-06-10 in Tijuana = 2030-06-11T06:30Z. Resolving the date
    // key in CDMX would ask availability for the WRONG day (2030-06-11).
    prisma.tenant.findUnique.mockResolvedValue({
      ...tenantRow,
      timezone: 'America/Tijuana',
    });
    const lateStart = zonedToUtc('2030-06-10', '23:30', 'America/Tijuana');
    availabilityService.getAvailableSlots.mockResolvedValue([
      {
        start: lateStart.toISOString(),
        end: new Date(lateStart.getTime() + 60 * 60 * 1000).toISOString(),
      },
    ]);

    await bookingService.createBooking(
      TENANT_ID,
      buildDto({ startTime: lateStart.toISOString(), clientEmail: undefined }),
    );

    expect(availabilityService.getAvailableSlots).toHaveBeenCalledWith(
      expect.objectContaining({
        date: '2030-06-10',
        timezone: 'America/Tijuana',
      }),
    );
  });

  it('formats the confirmation email date and time in the tenant timezone', async () => {
    // 10:00 in Cancun (UTC-5, no DST) = 15:00Z; formatted in CDMX it would say 09:00
    prisma.tenant.findUnique.mockResolvedValue({
      ...tenantRow,
      timezone: 'America/Cancun',
    });
    const cancunStart = zonedToUtc(FUTURE_DATE, '10:00', 'America/Cancun');
    availabilityService.getAvailableSlots.mockResolvedValue([
      {
        start: cancunStart.toISOString(),
        end: new Date(cancunStart.getTime() + 60 * 60 * 1000).toISOString(),
      },
    ]);

    await bookingService.createBooking(
      TENANT_ID,
      buildDto({ startTime: cancunStart.toISOString() }),
    );

    expect(emailService.sendBookingConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({
        time: expect.stringMatching(/10:00/),
        date: expect.stringContaining('junio'),
        manageUrl: expect.stringMatching(
          /^https:\/\/app\.test\/cita\/.+\.sig$/,
        ),
      }),
    );
  });

  it('rejects when the service does not exist or is inactive', async () => {
    prisma.service.findFirst.mockResolvedValue(null);

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects when the employee does not belong to the tenant or is inactive', async () => {
    prisma.employee.findFirst.mockResolvedValue(null);

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects when the employee does not offer the service', async () => {
    prisma.employeeService.findFirst.mockResolvedValue(null);

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects bookings in the past', async () => {
    const dto = buildDto({ startTime: '2020-01-01T16:00:00.000Z' });

    await expect(
      bookingService.createBooking(TENANT_ID, dto),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects instants that are not one of the available slots (off-grid or taken)', async () => {
    const offGrid = new Date(futureStart.getTime() + 7 * 60 * 1000); // 10:07
    const dto = buildDto({ startTime: offGrid.toISOString() });

    await expect(
      bookingService.createBooking(TENANT_ID, dto),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('maps the DB exclusion-constraint violation to a 409', async () => {
    prisma.$transaction.mockRejectedValue(pgError('23P01'));

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('maps a Postgres deadlock (40P01) between concurrent bookings to a 409', async () => {
    prisma.$transaction.mockRejectedValue(pgError('40P01'));

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('detects conflicts by the Postgres error code, not by message text', async () => {
    const lookalike = new Error(
      'value "appointment_no_overlap 23P01 40P01" too long for type character varying(10)',
    );
    prisma.$transaction.mockRejectedValue(lookalike);

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBe(lookalike);
  });

  it('still surfaces unrelated database errors unchanged', async () => {
    const dbError = new Error('connection terminated unexpectedly');
    prisma.$transaction.mockRejectedValue(dbError);

    await expect(
      bookingService.createBooking(TENANT_ID, buildDto()),
    ).rejects.toBe(dbError);
  });

  it('does not send email when clientEmail is missing', async () => {
    await bookingService.createBooking(
      TENANT_ID,
      buildDto({ clientEmail: undefined }),
    );

    // The tenant is loaded ONCE for its timezone; no extra fetch for email
    expect(prisma.tenant.findUnique).toHaveBeenCalledTimes(1);
    expect(emailService.sendBookingConfirmation).not.toHaveBeenCalled();
  });
});

describe('BookingService.createPublicBooking', () => {
  it('throws 404 for an unknown or inactive tenant slug', async () => {
    const prisma = {
      tenant: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new BookingService(
      prisma as never,
      null as never,
      null as never,
      null as never,
    );

    await expect(
      service.createPublicBooking('no-existe', buildDto()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

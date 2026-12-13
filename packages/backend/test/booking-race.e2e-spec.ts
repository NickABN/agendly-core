import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { AllExceptionsFilter } from './../src/common/filters/all-exceptions.filter';
import { isNoOverlapViolation } from './../src/availability/booking.service';

const DAYS = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
] as const;

const CONCURRENCY = 10;

describe('Booking race against real PostgreSQL (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  const slug = `e2e-race-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let tenantId: string;
  let serviceId: string;
  let employeeA: string;
  let employeeB: string;
  let date: string;

  const phone = (i: number) => `+5255${String(10000000 + i)}`;

  const book = (employeeId: string, startTime: string, i: number) =>
    request(app.getHttpServer())
      .post('/availability/book')
      .query({ tenantSlug: slug })
      .send({
        employeeId,
        serviceId,
        startTime,
        clientName: `Client ${i}`,
        clientPhone: phone(i),
      });

  const slotsFor = async (employeeId: string): Promise<string[]> => {
    const res = await request(app.getHttpServer())
      .get('/availability/slots')
      .query({ tenantSlug: slug, employeeId, serviceId, date })
      .expect(200);
    return (res.body as Array<{ start: string }>).map((s) => s.start);
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Rate limiting is not under test; allow the concurrent burst.
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: async () => ({
          totalHits: 0,
          timeToExpire: 0,
          isBlocked: false,
          timeToBlockExpire: 0,
        }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    prisma = app.get(PrismaService);

    // 14 days ahead (UTC) keeps the day safely in the future in any timezone.
    date = new Date(Date.now() + 14 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);

    const tenant = await prisma.tenant.create({
      data: {
        name: 'E2E Race Salon',
        slug,
        trialEndsAt: new Date(Date.now() + 14 * 24 * 3600 * 1000),
        isActive: true,
      },
    });
    tenantId = tenant.id;

    const service = await prisma.service.create({
      data: { tenantId, name: 'Cut', durationMinutes: 60, priceMXN: 100 },
    });
    serviceId = service.id;

    const [a, b] = await Promise.all(
      ['A', 'B'].map((name) =>
        prisma.employee.create({ data: { tenantId, name: `Stylist ${name}` } }),
      ),
    );
    employeeA = a.id;
    employeeB = b.id;

    await prisma.employeeService.createMany({
      data: [
        { employeeId: employeeA, serviceId },
        { employeeId: employeeB, serviceId },
      ],
    });
    await prisma.schedule.createMany({
      data: [employeeA, employeeB].flatMap((employeeId) =>
        DAYS.map((dayOfWeek) => ({
          tenantId,
          employeeId,
          dayOfWeek,
          startTime: '09:00',
          endTime: '17:00',
        })),
      ),
    });
  });

  afterAll(async () => {
    if (prisma && tenantId) {
      // Everything else hangs off the tenant with onDelete: Cascade.
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await app?.close();
  });

  it('lets exactly one of N concurrent bookings for the same employee and slot win', async () => {
    const [slot] = await slotsFor(employeeA);
    expect(slot).toBeDefined();

    const responses = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) => book(employeeA, slot, i)),
    );

    const statuses = responses.map((r) => r.status);
    const created = statuses.filter((s) => s === 201);
    const conflicts = statuses.filter((s) => s === 409);
    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(CONCURRENCY - 1);

    const rows = await prisma.appointment.findMany({
      where: {
        tenantId,
        employeeId: employeeA,
        startTime: new Date(slot),
        status: 'CONFIRMED',
      },
    });
    expect(rows).toHaveLength(1);
    const winner = responses.find((r) => r.status === 201)!;
    expect((winner.body as { id: string }).id).toBe(rows[0].id);

    // Aggregated log for the report.
    console.info(
      `race result: ${created.length}x201, ${conflicts.length}x409, ${rows.length} CONFIRMED row(s)`,
    );
  });

  it('allows concurrent bookings of the same slot for two different employees', async () => {
    const slotsA = await slotsFor(employeeA);
    const slotsB = await slotsFor(employeeB);
    // First slot is taken for employee A by the previous test; use a common free one.
    const slot = slotsA.find((s) => slotsB.includes(s));
    expect(slot).toBeDefined();

    const responses = await Promise.all([
      book(employeeA, slot!, 100),
      book(employeeB, slot!, 101),
    ]);

    expect(responses.map((r) => r.status)).toEqual([201, 201]);
    const rows = await prisma.appointment.findMany({
      where: { tenantId, startTime: new Date(slot!), status: 'CONFIRMED' },
    });
    expect(rows.map((r) => r.employeeId).sort()).toEqual(
      [employeeA, employeeB].sort(),
    );
  });

  it('rejects overlapping ranges at the database level, bypassing slot validation', async () => {
    const base = new Date(`${date}T20:00:00.000Z`).getTime();
    const min = 60_000;
    // Different starts, overlapping ranges: [0,60) vs [30,90).
    const ranges = [0, 30].map((offset) => ({
      start: new Date(base + offset * min),
      end: new Date(base + (offset + 60) * min),
    }));

    // Hold the first insert open while submitting the second to avoid PostgreSQL's
    // nondeterministic deadlock when both conflicting inserts start simultaneously.
    let allowFirstCommit!: () => void;
    const firstCommitAllowed = new Promise<void>((resolve) => {
      allowFirstCommit = resolve;
    });
    let firstInsertReady!: () => void;
    const firstInsertWritten = new Promise<void>((resolve) => {
      firstInsertReady = resolve;
    });

    const firstInsert = prisma.$transaction(async (tx) => {
      const appointment = await tx.appointment.create({
        data: {
          tenantId,
          employeeId: employeeA,
          serviceId,
          clientName: 'Direct 0',
          clientPhone: phone(200),
          startTime: ranges[0].start,
          endTime: ranges[0].end,
        },
      });
      firstInsertReady();
      await firstCommitAllowed;
      return appointment;
    });
    await firstInsertWritten;

    const secondInsert = prisma.appointment.create({
      data: {
        tenantId,
        employeeId: employeeA,
        serviceId,
        clientName: 'Direct 1',
        clientPhone: phone(201),
        startTime: ranges[1].start,
        endTime: ranges[1].end,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    allowFirstCommit();

    const results = await Promise.allSettled([firstInsert, secondInsert]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    for (const r of rejected) {
      if (!isNoOverlapViolation(r.reason)) {
        throw new Error(
          `Expected an exclusion violation, received: ${String(r.reason)}`,
        );
      }
    }

    const rows = await prisma.appointment.count({
      where: {
        tenantId,
        employeeId: employeeA,
        startTime: { gte: new Date(base), lt: new Date(base + 90 * min) },
        status: 'CONFIRMED',
      },
    });
    expect(rows).toBe(1);
    console.info(
      `database constraint result: ${fulfilled.length} insert, ${rejected.length} exclusion violation, ${rows} CONFIRMED row(s)`,
    );
  });
});

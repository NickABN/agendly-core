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

describe('Appointment buffer blocking (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  const slug = `e2e-buffer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let tenantId: string;
  let bufferedServiceId: string;
  let unbufferedServiceId: string;
  let employeeId: string;
  let date: string;

  const phone = (i: number) => `+5255${String(10000000 + i)}`;

  const book = (serviceId: string, startTime: string, i: number) =>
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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Rate limiting is not under test.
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

    // Keep the test date safely in the future in every tenant timezone.
    date = new Date(Date.now() + 14 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);

    const tenant = await prisma.tenant.create({
      data: {
        name: 'E2E Buffer Salon',
        slug,
        trialEndsAt: new Date(Date.now() + 14 * 24 * 3600 * 1000),
        isActive: true,
      },
    });
    tenantId = tenant.id;

    const [bufferedService, unbufferedService] = await Promise.all([
      prisma.service.create({
        data: {
          tenantId,
          name: 'Buffered service',
          durationMinutes: 60,
          bufferMinutes: 15,
          priceMXN: 100,
        },
      }),
      prisma.service.create({
        data: {
          tenantId,
          name: 'Unbuffered service',
          durationMinutes: 60,
          bufferMinutes: 0,
          priceMXN: 100,
        },
      }),
    ]);
    bufferedServiceId = bufferedService.id;
    unbufferedServiceId = unbufferedService.id;

    const employee = await prisma.employee.create({
      data: { tenantId, name: 'Stylist' },
    });
    employeeId = employee.id;

    await prisma.employeeService.createMany({
      data: [bufferedServiceId, unbufferedServiceId].map((serviceId) => ({
        employeeId,
        serviceId,
      })),
    });
    await prisma.schedule.createMany({
      data: DAYS.map((dayOfWeek) => ({
        tenantId,
        employeeId,
        dayOfWeek,
        startTime: '09:00',
        endTime: '17:00',
      })),
    });
  });

  afterAll(async () => {
    if (prisma && tenantId) {
      // Everything else hangs off the tenant with onDelete: Cascade.
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await app?.close();
  });

  it('enforces the buffered range in PostgreSQL and allows the exact boundary', async () => {
    const start = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    start.setUTCHours(20, 0, 0, 0);
    const end = new Date(start.getTime() + 60 * 60 * 1000);

    const booked = {
      tenantId,
      employeeId,
      serviceId: bufferedServiceId,
      clientName: 'Buffered appointment',
      clientPhone: phone(201),
      startTime: start,
      endTime: end,
      bufferMinutes: 15,
      status: 'CONFIRMED' as const,
    };
    await prisma.appointment.create({ data: booked });

    let overlapError: unknown;
    try {
      await prisma.appointment.create({
        data: {
          ...booked,
          clientName: 'Inside buffer',
          clientPhone: phone(202),
          startTime: end,
          endTime: new Date(end.getTime() + 60 * 60 * 1000),
          bufferMinutes: 0,
        },
      });
    } catch (error) {
      overlapError = error;
    }
    expect(isNoOverlapViolation(overlapError)).toBe(true);

    const boundaryStart = new Date(end.getTime() + 15 * 60 * 1000);
    await expect(
      prisma.appointment.create({
        data: {
          ...booked,
          clientName: 'At buffer boundary',
          clientPhone: phone(203),
          startTime: boundaryStart,
          endTime: new Date(boundaryStart.getTime() + 60 * 60 * 1000),
          bufferMinutes: 0,
        },
      }),
    ).resolves.toMatchObject({ startTime: boundaryStart });
  });

  it('returns 409 when a different service is booked inside the buffer', async () => {
    const slotResponse = await request(app.getHttpServer())
      .get('/availability/slots')
      .query({
        tenantSlug: slug,
        employeeId,
        serviceId: bufferedServiceId,
        date,
      })
      .expect(200);
    const firstSlot = (slotResponse.body as Array<{ start: string }>)[0];
    expect(firstSlot).toBeDefined();

    await book(bufferedServiceId, firstSlot.start, 204).expect(201);

    const end = new Date(new Date(firstSlot.start).getTime() + 60 * 60 * 1000);
    await book(unbufferedServiceId, end.toISOString(), 205).expect(409);
  });
});

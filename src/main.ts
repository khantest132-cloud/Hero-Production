import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap() {
  // rawBody: true so Stripe webhook signature verification can use the exact payload
  const app = await NestFactory.create(AppModule, { rawBody: true });

  // Required for the Vite frontend (and any production SPA) to call the API.
  app.enableCors({
    origin: true, // reflect request origin — fine for demo; lock down in production
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'x-organization-id'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const port = process.env.PORT || 3000;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`Hero API listening on port ${port}`);
}

bootstrap();

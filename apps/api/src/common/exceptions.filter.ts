import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { redactText } from '@modelforge/shared';
import { correlationId } from './context';

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string;
  details?: unknown;
  correlationId?: string;
}

/** Centralised error handling: consistent JSON shape, no stack traces or secrets leaked to clients. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const body = this.toBody(exception);
    body.correlationId = correlationId();

    if (body.statusCode >= 500) {
      const err = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error({ err: { message: redactText(err.message), stack: err.stack }, correlationId: body.correlationId }, 'unhandled_error');
    }
    if (res.headersSent) return;
    res.status(body.statusCode).json(body);
  }

  private toBody(exception: unknown): ErrorBody {
    // Duck-typed: zod may be loaded through both its CJS and ESM entry points.
    if (exception instanceof ZodError || (exception as { name?: string })?.name === 'ZodError') {
      const zerr = exception as ZodError;
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'validation_error',
        message: 'Dữ liệu không hợp lệ',
        details: zerr.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const resp = exception.getResponse();
      const message = typeof resp === 'string' ? resp : ((resp as { message?: string | string[] }).message ?? exception.message);
      return {
        statusCode: status,
        error: (typeof resp === 'object' && (resp as { error?: string }).error) || HttpStatus[status]?.toLowerCase() || 'error',
        message: Array.isArray(message) ? message.join('; ') : message,
        details: typeof resp === 'object' ? (resp as { details?: unknown }).details : undefined,
      };
    }
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') return { statusCode: 409, error: 'conflict', message: 'Bản ghi đã tồn tại' };
      if (exception.code === 'P2025') return { statusCode: 404, error: 'not_found', message: 'Không tìm thấy' };
      if (exception.code === 'P2003') return { statusCode: 409, error: 'conflict', message: 'Ràng buộc dữ liệu không thoả mãn' };
    }
    return { statusCode: 500, error: 'internal_error', message: 'Đã có lỗi xảy ra. Vui lòng thử lại hoặc liên hệ quản trị viên kèm mã correlationId.' };
  }
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';
import { APP_CONFIG, AppConfig } from '../config/config';

@Injectable()
export class MailService {
  private readonly logger = new Logger('Mail');
  private readonly transport?: Transporter;

  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {
    if (cfg.SMTP_URL) this.transport = nodemailer.createTransport(cfg.SMTP_URL);
  }

  async sendPasswordReset(to: string, link: string): Promise<void> {
    const subject = 'Đặt lại mật khẩu ModelForge';
    const text = `Chào bạn,\n\nNhấn vào liên kết sau để đặt lại mật khẩu (hiệu lực 30 phút):\n${link}\n\nNếu bạn không yêu cầu, hãy bỏ qua email này.`;
    if (!this.transport) {
      // Development only (config forbids missing SMTP in production). The link is printed to the
      // local console so the flow can be tested without a mail server.
      this.logger.warn(`[DEV] Email tới ${to.replace(/(.).+(@.+)/, '$1***$2')}: ${link}`);
      return;
    }
    await this.transport.sendMail({ from: this.cfg.MAIL_FROM, to, subject, text });
  }
}

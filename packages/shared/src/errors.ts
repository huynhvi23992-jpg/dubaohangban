import { z, ZodErrorMap, ZodIssueCode } from 'zod';

/** Vietnamese messages for Zod's built-in checks (custom messages in schemas still win). */
export const viErrorMap: ZodErrorMap = (issue, ctx) => {
  switch (issue.code) {
    case ZodIssueCode.invalid_type:
      if (issue.received === 'undefined' || issue.received === 'null') return { message: 'Trường này là bắt buộc' };
      return { message: `Kiểu dữ liệu không hợp lệ (cần ${issue.expected})` };
    case ZodIssueCode.too_small:
      if (issue.type === 'string') return { message: Number(issue.minimum) <= 1 ? 'Trường này là bắt buộc' : `Tối thiểu ${issue.minimum} ký tự` };
      if (issue.type === 'number') return { message: `Giá trị tối thiểu là ${issue.minimum}` };
      if (issue.type === 'array') return { message: `Cần ít nhất ${issue.minimum} phần tử` };
      break;
    case ZodIssueCode.too_big:
      if (issue.type === 'string') return { message: `Tối đa ${issue.maximum} ký tự` };
      if (issue.type === 'number') return { message: `Giá trị tối đa là ${issue.maximum}` };
      if (issue.type === 'array') return { message: `Tối đa ${issue.maximum} phần tử` };
      break;
    case ZodIssueCode.invalid_string:
      if (issue.validation === 'email') return { message: 'Email không hợp lệ' };
      if (issue.validation === 'url') return { message: 'URL không hợp lệ' };
      if (issue.validation === 'uuid') return { message: 'Mã định danh không hợp lệ' };
      if (typeof issue.validation === 'object' && 'startsWith' in issue.validation) return { message: `Phải bắt đầu bằng "${issue.validation.startsWith}"` };
      return { message: 'Định dạng không hợp lệ' };
    case ZodIssueCode.invalid_enum_value:
      return { message: `Giá trị không hợp lệ, chọn một trong: ${issue.options.join(', ')}` };
    case ZodIssueCode.not_finite:
      return { message: 'Số không hợp lệ' };
    case ZodIssueCode.invalid_union_discriminator:
      return { message: 'Loại không hợp lệ' };
    default:
      break;
  }
  return { message: ctx.defaultError };
};

// Applied to this package's Zod instance, which builds every shared schema (web and API alike).
z.setErrorMap(viErrorMap);

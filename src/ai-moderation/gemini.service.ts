import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';
import sharp from 'sharp';
import {
  ForumModerationResult,
  ModerationDecision,
  ModerationResult,
} from './ai-moderation.interface';

export class TransientAiModerationError extends Error {
  constructor(
    message: string,
    public readonly causeError?: unknown,
  ) {
    super(message);
    this.name = 'TransientAiModerationError';
  }
}

@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);
  private readonly aiClient: GoogleGenAI | null = null;
  private readonly modelName: string;
  private readonly forumTextModelName: string;

  constructor(private readonly configService: ConfigService) {
    const apiKey =
      this.configService.get<string>('GEMINI_API_KEY') ||
      process.env.GEMINI_API_KEY;

    this.modelName =
      this.configService.get<string>('GEMINI_MODERATION_MODEL') ||
      process.env.GEMINI_MODERATION_MODEL ||
      'gemini-3.5-flash-lite';

    this.forumTextModelName =
      this.configService.get<string>('GEMINI_FORUM_MODERATION_MODEL') ||
      process.env.GEMINI_FORUM_MODERATION_MODEL ||
      'gemini-3.5-flash-lite';

    if (apiKey && apiKey.trim().length > 0) {
      try {
        this.aiClient = new GoogleGenAI({ apiKey });
        this.logger.log(
          `GeminiService initialized successfully with model: ${this.modelName}`,
        );
      } catch (err) {
        this.logger.error('Failed to initialize GoogleGenAI client', err);
      }
    } else {
      this.logger.warn(
        'GEMINI_API_KEY is not configured. AI Moderation will REJECT listings until configured.',
      );
    }
  }

  /**
   * Moderates listing content (title, description, images) using Gemini API
   * following strict 4-step sequential moderation pipeline.
   */
  async moderateListing(data: {
    id: string;
    title: string;
    description?: string | null;
    listingType?: string;
    saleType?: string;
    imageUrls?: string[];
  }): Promise<ModerationResult> {
    if (!this.aiClient) {
      this.logger.warn(
        `Listing ${data.id}: No GEMINI_API_KEY available. Setting to REJECT.`,
      );
      return {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        imagesMatch: false,
        communityViolation: false,
        reasons: ['Hệ thống AI chưa được cấu hình API Key. Tin đăng bị từ chối.'],
      };
    }

    try {
      const parts: any[] = [];

      // 1. Prepare image parts: process ALL uploaded images (never drop any image!)
      const imagesToProcess = data.imageUrls || [];
      for (const imageUrl of imagesToProcess) {
        try {
          const imagePart = await this.fetchImageInlineData(imageUrl);
          if (imagePart) {
            parts.push(imagePart);
          } else {
            this.logger.warn(`Could not load image data for: ${imageUrl}`);
          }
        } catch (imgErr) {
          this.logger.warn(
            `Failed to download listing image for moderation: ${imageUrl}`,
            imgErr,
          );
        }
      }

      // 2. Prepare structured 4-step prompt
      const prompt = `Bạn là hệ thống AI kiểm duyệt tin đăng bất động sản chuyên nghiệp cho nền tảng "Homers Property".
Nhiệm vụ của bạn là đánh giá tính hợp lệ của bài đăng dựa trên Tiêu đề (Title), Mô tả (Description) và Danh sách Hình ảnh đính kèm theo quy trình 4 BƯỚC TUẦN TỰ sau:

=== BƯỚC 1: KIỂM DUYỆT TIÊU ĐỀ (TITLE) ===
Tiêu đề BẮT BUỘC phải liên quan đến lĩnh vực Bất động sản (mua bán, cho thuê nhà, căn hộ, chung cư, phòng trọ, đất đai, mặt bằng, văn phòng, tìm bạn ở ghép...).
1.1. Nếu Tiêu đề vi phạm tiêu chuẩn cộng đồng (chứa từ ngữ 18+, khiêu dâm, bạo lực, thô tục, lừa đảo):
     -> Đánh dấu: titleValid = false, titleViolationReason = "Tiêu đề vi phạm tiêu chuẩn cộng đồng"
1.2. Nếu Tiêu đề không liên quan đến bất động sản (ví dụ: rao bán xe ô tô, xe máy, Fortuner, xe tải, bán điện thoại, tuyển dụng, cho vay tiền, cờ bạc, đa cấp, mua bán đồ gia dụng linh tinh...):
     -> Đánh dấu: titleValid = false, titleViolationReason = "Tiêu đề không liên quan đến bất động sản"
1.3. Nếu Tiêu đề hợp lệ liên quan đến bất động sản:
     -> Đánh dấu: titleValid = true, titleViolationReason = null

=== BƯỚC 2: KIỂM DUYỆT MÔ TẢ (DESCRIPTION) ===
2.1. Nếu Mô tả vi phạm tiêu chuẩn cộng đồng (chứa từ ngữ 18+, khiêu dâm, bạo lực, xúc phạm, lừa đảo):
     -> Đánh dấu: descriptionValid = false, descriptionViolationReason = "Mô tả vi phạm tiêu chuẩn cộng đồng"
2.2. Nếu Mô tả dùng để quảng cáo dịch vụ cấm hoặc bán sản phẩm phi bất động sản (rao bán xe, điện thoại, sim số, cho vay tiền, cờ bạc...):
     -> Đánh dấu: descriptionValid = false, descriptionViolationReason = "Mô tả không liên quan đến bất động sản"
2.3. LƯU Ý ĐẶC BIỆT: Mô tả ngắn gọn chỉ ghi thông tin liên hệ (như "Zalo: 0903...", "Liên hệ chính chủ", "Xem nhà báo trước 30 phút", "Giá thương lượng", "Miễn trung gian"...) hoặc bỏ trống -> HOÀN TOÀN HỢP LỆ.
     -> Đánh dấu: descriptionValid = true, descriptionViolationReason = null

=== BƯỚC 3: KIỂM DUYỆT HÌNH ẢNH (IMAGES) ===
Phải kiểm tra kỹ TẤT CẢ các ảnh được cung cấp:
3.1. NGUYÊN TẮC BẤT DI BẤT DỊCH VỀ 18+ / NHẠY CẢM:
     Nếu CÓ BẤT KỲ ẢNH NÀO chứa nội dung 18+, khỏa thân, bán khỏa thân, hở hang bộ phận nhạy cảm, gợi dục, bạo lực, vũ khí, máu me:
     -> BẮT BUỘC ĐÁNH DẤU: imagesValid = false, imagesViolationReason = "Hình ảnh vi phạm tiêu chuẩn cộng đồng" (LẬP TỨC TỪ CHỐI BÀI ĐĂNG!)
3.2. Nếu ảnh không phải là bất động sản (ảnh meme, hoạt hình, đồ ăn, xe cộ, động vật, ảnh selfie chân dung người, rác rưởi...):
     -> Đánh dấu: imagesValid = false, imagesViolationReason = "Hình ảnh không liên quan đến bất động sản"
3.3. Nếu tất cả các ảnh đều là hình ảnh bất động sản (nhà, phòng ngủ, phòng khách, nhà vệ sinh, chung cư, nội thất, ban công, view, tòa nhà, đất đai, ngõ hẻm...) và không có ảnh nhạy cảm:
     -> Đánh dấu: imagesValid = true, imagesViolationReason = null

=== BƯỚC 4: XÉT TÍNH TƯƠNG THÍCH (CHỈ XÉT KHI CẢ BƯỚC 1, 2, 3 ĐỀU ĐẠT - VALID) ===
Nếu bất kỳ bước nào trong Bước 1, 2, 3 bị vi phạm, BỎ QUA Bước 4.
Chỉ khi titleValid = true, descriptionValid = true VÀ imagesValid = true, mới xét:

4.1. Tính liên quan giữa Tiêu đề và Mô tả:
     - Description KHÔNG BẮT BUỘC phải nhắc lại Tiêu đề (như đã nêu ở Bước 2.3).
     - Chỉ đánh dấu mâu thuẫn khi có sự ĐỐI NGHỊCH RÕ RÀNG VỀ LOẠI HÌNH BẤT ĐỘNG SẢN:
       Ví dụ: Tiêu đề ghi "Bán đất nền", nhưng Mô tả lại ghi "Cho thuê căn hộ chung cư 2 phòng ngủ full nội thất".
     - Nếu có mâu thuẫn rõ rệt:
       -> Đánh dấu: titleDescriptionConsistent = false, titleDescriptionMismatchReason = "Tiêu đề và mô tả mâu thuẫn nhau"
     - Nếu không mâu thuẫn:
       -> Đánh dấu: titleDescriptionConsistent = true, titleDescriptionMismatchReason = null

4.2. Tính liên quan giữa Hình ảnh và Tiêu đề:
     - QUY TẮC: "Chỉ loại khi mâu thuẫn QUÁ LỘ LIỄU".
     - Ví dụ mâu thuẫn quá lộ liễu: Tiêu đề ghi "Bán căn hộ chung cư cao cấp", nhưng TOÀN BỘ hình ảnh chỉ chụp một bãi đất trống hoang sơ không có nhà cửa/công trình.
     - Còn nếu Tiêu đề là chung cư mà hình ảnh chụp tòa nhà, view ban công, phòng khách, khuôn viên -> HOÀN TOÀN HỢP LỆ.
     - Nếu mâu thuẫn quá lộ liễu:
       -> Đánh dấu: imagesTitleConsistent = false, imagesTitleMismatchReason = "Hình ảnh mâu thuẫn với tiêu đề"
     - Nếu phù hợp hoặc có thể chấp nhận được:
       -> Đánh dấu: imagesTitleConsistent = true, imagesTitleMismatchReason = null

=== QUY TẮC KẾT LUẬN (DECISION & REASONS) ===
- Nếu có bất kỳ lý do vi phạm nào được ghi nhận ở trên:
  * decision = "REJECT"
  * reasons = mảng chứa đúng các chuỗi lý do vi phạm đã xác định (không giải thích dông dài, không mô tả chi tiết ảnh).
- Nếu không có bất kỳ vi phạm nào:
  * decision = "APPROVE"
  * reasons = []

THÔNG TIN BÀI ĐĂNG CẦN DUYỆT:
- Tiêu đề: ${data.title}
- Mô tả: ${data.description || 'Không có mô tả'}
- Loại hình: ${data.listingType || 'Không xác định'}
- Hình thức: ${data.saleType || 'Không xác định'}
- Tổng số lượng ảnh kèm theo: ${parts.length} ảnh

YÊU CẦU ĐẦU RA:
Trả về BẮT BUỘC định dạng JSON chuẩn theo Schema sau:
{
  "titleValid": boolean,
  "titleViolationReason": string | null,
  "descriptionValid": boolean,
  "descriptionViolationReason": string | null,
  "imagesValid": boolean,
  "imagesViolationReason": string | null,
  "titleDescriptionConsistent": boolean,
  "titleDescriptionMismatchReason": string | null,
  "imagesTitleConsistent": boolean,
  "imagesTitleMismatchReason": string | null,
  "decision": "APPROVE" | "REJECT",
  "confidence": number,
  "intent": "RENT" | "ROOMMATE" | "BUY_SELL" | "UNKNOWN",
  "reasons": string[]
}`;

      parts.unshift(prompt);

      const candidateModels = [
        this.modelName,
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3-flash-preview',
        'gemini-flash-lite-latest',
        'gemini-3.5-flash',
      ].filter((m, i, arr) => m && arr.indexOf(m) === i);

      const rawText = await this.generateWithModelFallback({
        contents: parts,
        candidateModels,
        timeoutMs: 25_000,
        entityLabel: `listing ${data.id}`,
      });

      return this.parseModerationResponse(rawText);
    } catch (error: any) {
      if (
        error instanceof TransientAiModerationError ||
        this.isTransientAiError(error)
      ) {
        this.logger.warn(
          `Transient Gemini API outage for listing ${data.id} (will defer to BullMQ retry): ${error?.message || error}`,
        );
        throw error instanceof TransientAiModerationError
          ? error
          : new TransientAiModerationError(
              error?.message || 'Gemini API temporarily unavailable',
              error,
            );
      }

      this.logger.error(
        `Non-transient Gemini API moderation error for listing ${data.id}: ${error?.message || error}`,
      );

      return {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        imagesMatch: false,
        communityViolation: false,
        reasons: [
          'Hệ thống AI kiểm duyệt gặp sự cố tạm thời. Vui lòng bấm "Gửi duyệt lại" sau ít phút.',
        ],
      };
    }
  }

  /**
   * Moderates text-only forum post content (title + description) without any image processing.
   */
  async moderateForumPost(data: {
    id: string;
    title: string;
    description: string;
    needType?: string | null;
    needSaleType?: string | null;
  }): Promise<ForumModerationResult> {
    if (!this.aiClient) {
      this.logger.warn(
        `ForumPost ${data.id}: No GEMINI_API_KEY available. Setting to REJECT.`,
      );
      return {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        communityViolation: false,
        reasons: [
          'Hệ thống AI chưa được cấu hình API Key. Bài đăng bị từ chối.',
        ],
      };
    }

    try {
      const prompt = `Bạn là hệ thống AI kiểm duyệt bài đăng tìm kiếm/nhu cầu bất động sản chuyên nghiệp trên diễn đàn "Homers Property".
Bài đăng trên diễn đàn CHỈ GỒM VĂN BẢN: Tiêu đề (Title) và Mô tả chi tiết (Description).
Nhiệm vụ của bạn là đánh giá tính hợp lệ của bài đăng theo quy trình 3 BƯỚC TUẦN TỰ sau:

=== BƯỚC 1: KIỂM DUYỆT TIÊU ĐỀ (TITLE) ===
Tiêu đề BẮT BUỘC phải liên quan đến lĩnh vực Bất động sản (cần thuê, cần mua, tìm phòng trọ, tìm căn hộ, chung cư, nhà nguyên căn, đất nền, mặt bằng, văn phòng, tìm người ở ghép, hỏi đáp khu vực sinh sống...).
1.1. Nếu Tiêu đề vi phạm tiêu chuẩn cộng đồng (chứa từ ngữ 18+, khiêu dâm, mại dâm, bạo lực, thô tục, xúc phạm, lừa đảo, cờ bạc, cá độ):
     -> Đánh dấu: titleValid = false, titleViolationReason = "Tiêu đề vi phạm tiêu chuẩn cộng đồng"
1.2. Nếu Tiêu đề không liên quan đến bất động sản (ví dụ: mua bán xe máy, ô tô, điện thoại, cho vay tiền, tín dụng đen, tuyển dụng đa cấp, quảng cáo dịch vụ linh tinh ngoài bất động sản...):
     -> Đánh dấu: titleValid = false, titleViolationReason = "Tiêu đề không liên quan đến nhu cầu bất động sản"
1.3. Nếu Tiêu đề hợp lệ liên quan đến bất động sản:
     -> Đánh dấu: titleValid = true, titleViolationReason = null

=== BƯỚC 2: KIỂM DUYỆT MÔ TẢ CHI TIẾT (DESCRIPTION) ===
2.1. Nếu Mô tả vi phạm tiêu chuẩn cộng đồng (chứa từ ngữ 18+, khiêu dâm, bạo lực, chửi bới, xúc phạm, lừa đảo, cờ bạc, chất cấm):
     -> Đánh dấu: descriptionValid = false, descriptionViolationReason = "Nội dung mô tả vi phạm tiêu chuẩn cộng đồng"
2.2. Nếu Mô tả dùng để spam, quảng cáo dịch vụ cấm hoặc rao bán/tìm kiếm sản phẩm phi bất động sản (xe cộ, điện thoại, sim số, vay vốn, cờ bạc...):
     -> Đánh dấu: descriptionValid = false, descriptionViolationReason = "Nội dung mô tả không liên quan đến bất động sản"
2.3. Nếu Mô tả nêu nhu cầu tìm nhà/phòng/đất/mặt bằng, ngân sách, diện tích, khu vực, tiện ích mong muốn hoặc thông tin liên hệ (SĐT, Zalo...):
     -> Đánh dấu: descriptionValid = true, descriptionViolationReason = null

=== BƯỚC 3: TÍNH NHẤT QUÁN GIỮA TIÊU ĐỀ VÀ MÔ TẢ (CHỈ XÉT KHI CẢ BƯỚC 1 VÀ 2 ĐỀU ĐẠT) ===
Nếu Bước 1 hoặc Bước 2 bị vi phạm, BỎ QUA Bước 3.
Chỉ khi titleValid = true VÀ descriptionValid = true mới xét:
- Chỉ đánh dấu mâu thuẫn khi Tiêu đề và Mô tả ĐỐI NGHỊCH RÕ RÀNG VỀ LOẠI HÌNH / MỤC ĐÍCH BẤT ĐỘNG SẢN (Ví dụ: Tiêu đề ghi "Cần mua đất nền thổ cư lâu dài", nhưng Mô tả lại ghi "Cần tìm phòng trọ sinh viên ở ghép giá 1.5 triệu/tháng").
- Nếu mâu thuẫn rõ rệt:
  -> Đánh dấu: titleDescriptionConsistent = false, titleDescriptionMismatchReason = "Tiêu đề và nội dung mô tả mâu thuẫn nhau"
- Nếu phù hợp hoặc bổ sung chi tiết cho nhau:
  -> Đánh dấu: titleDescriptionConsistent = true, titleDescriptionMismatchReason = null

=== QUY TẮC KẾT LUẬN (DECISION & REASONS) ===
- Nếu có bất kỳ lý do vi phạm nào ở trên:
  * decision = "REJECT"
  * reasons = mảng chứa đúng các chuỗi lý do vi phạm đã xác định (ngắn gọn, rõ ràng).
- Nếu không có vi phạm nào:
  * decision = "APPROVE"
  * reasons = []

THÔNG TIN BÀI ĐĂNG CẦN DUYỆT:
- Tiêu đề: ${data.title}
- Mô tả chi tiết: ${data.description}
- Hình thức nhu cầu: ${data.needSaleType === 'SALE' ? 'Cần mua' : data.needSaleType === 'RENT' ? 'Cần thuê' : 'Không chỉ định'}
- Loại bất động sản: ${data.needType || 'Không chỉ định'}

YÊU CẦU ĐẦU RA:
Trả về BẮT BUỘC định dạng JSON chuẩn theo Schema sau:
{
  "titleValid": boolean,
  "titleViolationReason": string | null,
  "descriptionValid": boolean,
  "descriptionViolationReason": string | null,
  "titleDescriptionConsistent": boolean,
  "titleDescriptionMismatchReason": string | null,
  "decision": "APPROVE" | "REJECT",
  "confidence": number,
  "intent": "RENT" | "ROOMMATE" | "BUY_SELL" | "UNKNOWN",
  "reasons": string[]
}`;

      const candidateTextModels = [
        this.forumTextModelName,
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3-flash-preview',
        'gemini-flash-lite-latest',
        'gemma-4-26b-a4b-it',
        'gemma-4-31b-it',
      ].filter((m, i, arr) => m && arr.indexOf(m) === i);

      const rawText = await this.generateWithModelFallback({
        contents: prompt,
        candidateModels: candidateTextModels,
        timeoutMs: 15_000,
        entityLabel: `forum post ${data.id}`,
      });

      return this.parseForumModerationResponse(rawText);
    } catch (error: any) {
      if (
        error instanceof TransientAiModerationError ||
        this.isTransientAiError(error)
      ) {
        this.logger.warn(
          `Transient AI outage for forum post ${data.id} (will defer to BullMQ retry): ${error?.message || error}`,
        );
        throw error instanceof TransientAiModerationError
          ? error
          : new TransientAiModerationError(
              error?.message || 'Text AI API temporarily unavailable',
              error,
            );
      }

      this.logger.error(
        `Non-transient AI forum moderation error for post ${data.id}: ${error?.message || error}`,
      );
      return {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        communityViolation: false,
        reasons: [
          'Hệ thống AI kiểm duyệt gặp sự cố tạm thời. Vui lòng bấm "Gửi duyệt lại" sau ít phút.',
        ],
      };
    }
  }

  private parseForumModerationResponse(text: string): ForumModerationResult {
    try {
      let cleanJson = text
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const firstBrace = cleanJson.indexOf('{');
      const lastBrace = cleanJson.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        cleanJson = cleanJson.slice(firstBrace, lastBrace + 1);
      }

      const parsed = JSON.parse(cleanJson);
      const reasons: string[] = [];

      if (parsed.titleValid === false && parsed.titleViolationReason) {
        reasons.push(parsed.titleViolationReason);
      }

      if (
        parsed.descriptionValid === false &&
        parsed.descriptionViolationReason
      ) {
        reasons.push(parsed.descriptionViolationReason);
      }

      if (
        parsed.titleValid !== false &&
        parsed.descriptionValid !== false &&
        parsed.titleDescriptionConsistent === false &&
        parsed.titleDescriptionMismatchReason
      ) {
        reasons.push(parsed.titleDescriptionMismatchReason);
      }

      if (reasons.length === 0 && parsed.decision === 'REJECT') {
        if (Array.isArray(parsed.reasons) && parsed.reasons.length > 0) {
          reasons.push(...parsed.reasons);
        } else {
          reasons.push('Nội dung không phù hợp với tiêu chuẩn kiểm duyệt');
        }
      }

      const uniqueReasons = Array.from(new Set(reasons));
      const decision: ModerationDecision =
        uniqueReasons.length === 0 && parsed.decision === 'APPROVE'
          ? 'APPROVE'
          : 'REJECT';

      const validIntents = ['RENT', 'ROOMMATE', 'BUY_SELL', 'UNKNOWN'];
      const intent = validIntents.includes(parsed.intent)
        ? parsed.intent
        : 'UNKNOWN';

      const hasCommunityViolation = uniqueReasons.some((r) =>
        r.toLowerCase().includes('tiêu chuẩn cộng đồng'),
      );

      return {
        decision,
        confidence:
          typeof parsed.confidence === 'number' ? parsed.confidence : 0.95,
        intent,
        titleDescriptionMatch: parsed.titleDescriptionConsistent !== false,
        communityViolation: hasCommunityViolation,
        reasons: uniqueReasons,
      };
    } catch (parseErr) {
      this.logger.error(
        `Failed to parse forum AI moderation response: "${text}"`,
        parseErr,
      );
      return {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        communityViolation: false,
        reasons: ['Không thể phân tích phản hồi từ AI kiểm duyệt.'],
      };
    }
  }

  /**
   * Helper to fetch an image and format as optimized inlineData for Gemini
   * (Resizes to max 512px WebP to minimize token consumption and payload size)
   */
  private async fetchImageInlineData(
    url: string,
  ): Promise<{ inlineData: { data: string; mimeType: string } } | null> {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        return null;
      }

      const arrayBuffer = await res.arrayBuffer();
      const rawBuffer = Buffer.from(arrayBuffer);

      // Cấp độ 2: Tối ưu chuyên sâu cho AI Worker:
      // Resize về tối đa 512px, nén WebP quality 70.
      const aiOptimizedBuffer = await sharp(rawBuffer)
        .rotate()
        .resize({
          width: 512,
          height: 512,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: 70 })
        .toBuffer();

      return {
        inlineData: {
          data: aiOptimizedBuffer.toString('base64'),
          mimeType: 'image/webp',
        },
      };
    } catch (error) {
      this.logger.warn(
        `Failed to process image for AI moderation: ${url}`,
        error,
      );
      return null;
    }
  }

  /**
   * Calls Google GenAI with multi-model fallback, per-call timeout, and jittered backoff on 503/429.
   */
  private async generateWithModelFallback(params: {
    contents: any;
    candidateModels: string[];
    timeoutMs: number;
    entityLabel: string;
  }): Promise<string> {
    if (!this.aiClient) {
      throw new Error('GoogleGenAI client is not initialized');
    }

    let lastError: any = null;
    let sawTransientError = false;

    for (let idx = 0; idx < params.candidateModels.length; idx++) {
      const model = params.candidateModels[idx];
      const isGemma = model.toLowerCase().includes('gemma');

      try {
        const response: any = await Promise.race([
          this.aiClient.models.generateContent({
            model,
            contents: params.contents,
            config: isGemma
              ? { temperature: 0.1 }
              : {
                  responseMimeType: 'application/json',
                  temperature: 0.1,
                },
          }),
          new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new TransientAiModerationError(
                    `Model ${model} timed out after ${params.timeoutMs}ms`,
                  ),
                ),
              params.timeoutMs,
            ),
          ),
        ]);

        if (response?.text && response.text.trim().length > 0) {
          if (idx > 0) {
            this.logger.log(
              `AI moderation for ${params.entityLabel} succeeded via fallback model "${model}"`,
            );
          }
          return response.text;
        }

        sawTransientError = true;
        lastError = new TransientAiModerationError(
          `Empty response returned by model ${model}`,
        );
      } catch (err: any) {
        lastError = err;
        const transient = this.isTransientAiError(err);
        if (transient) {
          sawTransientError = true;
        }

        this.logger.warn(
          `AI model "${model}" failed for ${params.entityLabel} (${transient ? 'transient' : 'error'}): ${err?.message || err}`,
        );

        // Brief jittered pause before trying next fallback model on 503 / 429
        if (transient && idx < params.candidateModels.length - 1) {
          const jitterMs = 400 + Math.floor(Math.random() * 500);
          await new Promise((resolve) => setTimeout(resolve, jitterMs));
        }
      }
    }

    if (sawTransientError || this.isTransientAiError(lastError)) {
      throw new TransientAiModerationError(
        `All candidate AI models (${params.candidateModels.join(', ')}) are temporarily unavailable: ${lastError?.message || 'UNAVAILABLE'}`,
        lastError,
      );
    }

    throw lastError || new TransientAiModerationError('No response from AI');
  }

  /**
   * Detects transient Google GenAI / network outages (503 high demand, 429 rate limit, 5xx, timeouts)
   * that should be retried via BullMQ instead of rejecting user content.
   */
  public isTransientAiError(error: any): boolean {
    if (!error) return false;
    if (error instanceof TransientAiModerationError) return true;

    const status = Number(error?.status ?? error?.code ?? error?.error?.code);
    if ([408, 429, 500, 502, 503, 504].includes(status)) {
      return true;
    }

    const msg = String(
      error?.message || error?.statusText || JSON.stringify(error),
    ).toLowerCase();

    return (
      msg.includes('503') ||
      msg.includes('429') ||
      msg.includes('500') ||
      msg.includes('502') ||
      msg.includes('504') ||
      msg.includes('unavailable') ||
      msg.includes('high demand') ||
      msg.includes('overloaded') ||
      msg.includes('resource_exhausted') ||
      msg.includes('quota') ||
      msg.includes('rate limit') ||
      msg.includes('deadline_exceeded') ||
      msg.includes('timed out') ||
      msg.includes('timeout') ||
      msg.includes('fetch failed') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('socket hang up') ||
      msg.includes('internal error')
    );
  }

  /**
   * Safely parses JSON response from Gemini according to standardized criteria.
   */
  private parseModerationResponse(text: string): ModerationResult {
    try {
      let cleanJson = text
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const firstBrace = cleanJson.indexOf('{');
      const lastBrace = cleanJson.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        cleanJson = cleanJson.slice(firstBrace, lastBrace + 1);
      }

      const parsed = JSON.parse(cleanJson);
      const reasons: string[] = [];

      // 1. Title violation check
      if (parsed.titleValid === false && parsed.titleViolationReason) {
        reasons.push(parsed.titleViolationReason);
      }

      // 2. Description violation check
      if (parsed.descriptionValid === false && parsed.descriptionViolationReason) {
        reasons.push(parsed.descriptionViolationReason);
      }

      // 3. Images violation check (Nudity/18+ or non-real estate)
      if (parsed.imagesValid === false && parsed.imagesViolationReason) {
        reasons.push(parsed.imagesViolationReason);
      }

      // 4. Consistency checks (Only if Title, Description, and Images are all individually valid)
      const allComponentsValid =
        parsed.titleValid !== false &&
        parsed.descriptionValid !== false &&
        parsed.imagesValid !== false;

      if (allComponentsValid) {
        if (
          parsed.titleDescriptionConsistent === false &&
          parsed.titleDescriptionMismatchReason
        ) {
          reasons.push(parsed.titleDescriptionMismatchReason);
        }

        if (
          parsed.imagesTitleConsistent === false &&
          parsed.imagesTitleMismatchReason
        ) {
          reasons.push(parsed.imagesTitleMismatchReason);
        }
      }

      // Fallback: If AI marked REJECT with parsed.reasons and reasons list is empty
      if (reasons.length === 0 && parsed.decision === 'REJECT') {
        if (Array.isArray(parsed.reasons) && parsed.reasons.length > 0) {
          reasons.push(...parsed.reasons);
        } else {
          reasons.push('Nội dung không phù hợp với tiêu chuẩn kiểm duyệt');
        }
      }

      const uniqueReasons = Array.from(new Set(reasons));
      const decision: ModerationDecision =
        uniqueReasons.length === 0 && parsed.decision === 'APPROVE'
          ? 'APPROVE'
          : 'REJECT';

      const validIntents = ['RENT', 'ROOMMATE', 'BUY_SELL', 'UNKNOWN'];
      const intent = validIntents.includes(parsed.intent)
        ? parsed.intent
        : 'UNKNOWN';

      const hasCommunityViolation = uniqueReasons.some((r) =>
        r.toLowerCase().includes('tiêu chuẩn cộng đồng'),
      );

      return {
        decision,
        confidence:
          typeof parsed.confidence === 'number' ? parsed.confidence : 0.95,
        intent,
        titleDescriptionMatch: parsed.titleDescriptionConsistent !== false,
        imagesMatch:
          parsed.imagesValid !== false &&
          parsed.imagesTitleConsistent !== false,
        communityViolation: hasCommunityViolation,
        reasons: uniqueReasons,
      };
    } catch (parseErr) {
      this.logger.error(
        `Failed to parse Gemini moderation response: "${text}"`,
        parseErr,
      );

      return {
        decision: 'REJECT',
        confidence: 0.5,
        intent: 'UNKNOWN',
        titleDescriptionMatch: false,
        imagesMatch: false,
        communityViolation: false,
        reasons: ['Không thể phân tích phản hồi từ AI kiểm duyệt.'],
      };
    }
  }
}

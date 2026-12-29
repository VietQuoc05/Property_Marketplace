import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { NeedType, NeedSaleType } from '@prisma/client';
import { ForumService } from './forum.service';
import { CreateForumPostDto } from './dto/create-forum-post.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@Controller('forum-posts')
export class ForumController {
  constructor(private readonly forumService: ForumService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateForumPostDto,
  ) {
    return this.forumService.create(userId, dto);
  }

  @Get()
  findAll(
    @Query('cityId') cityId?: string,
    @Query('districtId') districtId?: string,
    @Query('wardId') wardId?: string,
    @Query('needType') needType?: NeedType,
    @Query('needSaleType') needSaleType?: NeedSaleType,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.forumService.findAll({
      cityId,
      districtId,
      wardId,
      needType,
      needSaleType,
      page,
      limit,
    });
  }

  @Get('posting-status')
  @UseGuards(JwtAuthGuard)
  getPostingStatus(@CurrentUser('id') userId: string) {
    return this.forumService.getPostingStatus(userId);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  findMyPosts(@CurrentUser('id') userId: string) {
    return this.forumService.findMyPosts(userId);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.forumService.findOne(id);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  remove(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.forumService.remove(id, userId);
  }
}

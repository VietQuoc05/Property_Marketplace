import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { GamificationService } from './gamification.service';

@Controller('gamification')
export class GamificationController {
  constructor(private readonly gamificationService: GamificationService) {}

  @Get('me/daily-tasks')
  @UseGuards(JwtAuthGuard)
  getMyDailyTasks(@CurrentUser('id') userId: string) {
    return this.gamificationService.getDailyTasksOverview(userId);
  }
}

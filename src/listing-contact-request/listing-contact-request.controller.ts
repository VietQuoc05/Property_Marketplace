import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ListingContactRequestService } from './listing-contact-request.service';
import { CreateContactRequestDto } from './dto/create-contact-request.dto';

@Controller('listings')
export class ListingContactRequestController {
  constructor(
    private readonly listingContactRequestService: ListingContactRequestService,
  ) {}

  @Post(':id/contact-request')
  @UseGuards(JwtAuthGuard)
  addContactRequest(
    @Param('id') listingId: string,
    @CurrentUser() user: { id: string },
    @Body() dto?: CreateContactRequestDto,
  ) {
    return this.listingContactRequestService.addContactRequest(
      listingId,
      user.id,
      dto?.note,
    );
  }

  @Delete(':id/contact-request')
  @UseGuards(JwtAuthGuard)
  removeContactRequest(
    @Param('id') listingId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.listingContactRequestService.removeContactRequest(
      listingId,
      user.id,
    );
  }

  @Get(':id/contact-request/status')
  @UseGuards(JwtAuthGuard)
  getMyContactRequestStatus(
    @Param('id') listingId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.listingContactRequestService.getMyContactRequestStatus(
      listingId,
      user.id,
    );
  }

  @Get('contact-requested/me')
  @UseGuards(JwtAuthGuard)
  findMyContactRequestedListings(@CurrentUser() user: { id: string }) {
    return this.listingContactRequestService.findMyContactRequestedListings(
      user.id,
    );
  }

  @Get(':id/contact-requests')
  @UseGuards(JwtAuthGuard)
  findListingContactRequests(
    @Param('id') listingId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.listingContactRequestService.findListingContactRequests(
      listingId,
      user.id,
    );
  }

  @Get('contact-requests/me')
  @UseGuards(JwtAuthGuard)
  findAllContactRequestsOnMyListings(@CurrentUser() user: { id: string }) {
    return this.listingContactRequestService.findAllContactRequestsOnMyListings(
      user.id,
    );
  }
}

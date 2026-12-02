import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ConfirmTransferDto {
  @ApiProperty({
    example: 'Da thay +137.000d trong BIDV SmartBanking luc 13:15',
    required: false,
    description: 'Ghi chu cua nguoi xac nhan (vd: da kiem tra trong app ngan hang)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

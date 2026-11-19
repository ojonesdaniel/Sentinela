import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { AuthenticatedRequest } from '../auth/auth';
import { DiagnosisService } from './service';

export class EvaluationDto {
  @IsIn(['useful', 'partially_useful', 'not_useful']) evaluation!: 'useful' | 'partially_useful' | 'not_useful';
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

class MetricsQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(365) days = 30;
}

@Controller()
export class DiagnosisController {
  constructor(@Inject(DiagnosisService) private readonly diagnoses: DiagnosisService) {}

  @Get('diagnosis/config')
  config() {
    return this.diagnoses.config();
  }

  @Get('issues/:id/diagnoses')
  list(@Param('id', ParseUUIDPipe) id: string) {
    return this.diagnoses.list(id.toLowerCase());
  }

  @Post('issues/:id/diagnoses')
  @HttpCode(202)
  request(@Param('id', ParseUUIDPipe) id: string) {
    return this.diagnoses.request(id.toLowerCase(), 'manual');
  }

  @Patch('diagnoses/:id/evaluation')
  evaluate(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: EvaluationDto) {
    return this.diagnoses.evaluate(id.toLowerCase(), body.evaluation, body.note, req.user?.id ?? null);
  }

  @Get('diagnosis/metrics')
  metrics(@Query() query: MetricsQuery) {
    return this.diagnoses.metrics(query.days);
  }
}

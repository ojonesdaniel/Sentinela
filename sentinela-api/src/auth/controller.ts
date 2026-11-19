import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Req, Res } from '@nestjs/common';
import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Response } from 'express';
import { AuthService, AuthenticatedRequest, Public, Role, Roles, SESSION_COOKIE, readCookie } from './auth';

class LoginDto {
  @IsString() @MaxLength(254) email!: string;
  @IsString() @MaxLength(200) password!: string;
}
class SetupDto {
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsEmail() @MaxLength(254) email!: string;
  @IsString() @MaxLength(200) password!: string;
}
class ChangePasswordDto {
  @IsString() @MaxLength(200) currentPassword!: string;
  @IsString() @MaxLength(200) newPassword!: string;
}
class CreateUserDto extends SetupDto {
  @IsIn(['admin', 'analyst']) role!: Role;
}
class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsIn(['admin', 'analyst']) role?: Role;
  @IsOptional() @IsBoolean() active?: boolean;
}
class ResetPasswordDto {
  @IsString() @MaxLength(200) password!: string;
}

/** O cookie de sessão é HttpOnly e SameSite=Strict; em HTTPS defina COOKIE_SECURE=true. */
function setSessionCookie(res: Response, token: string, expires: Date) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.COOKIE_SECURE === 'true',
    path: '/',
    expires,
  });
}

@Controller('auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Public() @Get('status')
  async status(@Req() req: AuthenticatedRequest) {
    return {
      setupRequired: await this.auth.setupRequired(),
      user: await this.auth.userFromToken(readCookie(req, SESSION_COOKIE)),
    };
  }

  @Public() @Post('setup')
  async setup(@Body() body: SetupDto, @Res({ passthrough: true }) res: Response) {
    const session = await this.auth.setup(body.name, body.email, body.password);
    setSessionCookie(res, session.token, session.expires);
    return session.user;
  }

  @Public() @Post('login') @HttpCode(200)
  async login(@Body() body: LoginDto, @Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    const session = await this.auth.login(body.email, body.password, req.ip ?? '');
    setSessionCookie(res, session.token, session.expires);
    return session.user;
  }

  @Public() @Post('logout') @HttpCode(204)
  async logout(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(readCookie(req, SESSION_COOKIE));
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  @Get('me')
  me(@Req() req: AuthenticatedRequest) {
    return req.user;
  }

  @Post('password') @HttpCode(204)
  async changePassword(@Req() req: AuthenticatedRequest, @Body() body: ChangePasswordDto) {
    await this.auth.changePassword(req.user!, body.currentPassword, body.newPassword, readCookie(req, SESSION_COOKIE));
  }
}

@Controller('users')
@Roles('admin')
export class UsersController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Get()
  list() {
    return this.auth.listUsers();
  }

  @Post()
  create(@Body() body: CreateUserDto) {
    return this.auth.createUser(body.name, body.email, body.password, body.role);
  }

  @Patch(':id')
  update(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateUserDto) {
    return this.auth.updateUser(req.user!, id.toLowerCase(), body);
  }

  @Post(':id/password') @HttpCode(204)
  async resetPassword(@Param('id', ParseUUIDPipe) id: string, @Body() body: ResetPasswordDto) {
    await this.auth.resetPassword(id.toLowerCase(), body.password);
  }
}

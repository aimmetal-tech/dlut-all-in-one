PROMPTS = {
    "unavailable": "学校认证服务暂时不可用，请稍后重试。",
    "whistle": "i大工登录暂时不可用，请稍后重试或改用网页登录。",
    "whistleExpired": "会话失效，请重新登录",
    "verification": "暂时无法验证登录状态，请稍后重试。",
    "reauthenticate": "无法继续验证当前账号，请重新登录。",
    "expired": "学校会话已失效，请重新登录。",
    "damaged": "无法读取登录信息，请清除后重新登录。",
    "changed": "登录步骤已变化，请按当前页面继续。",
    "restart": "验证已过期，请重新登录。",
    "signedIn": "请先退出当前大工账号。",
    "missingCredentials": "请输入学号和统一身份认证密码。",
    "credentials": "账号或密码有误，请重新输入。",
    "webCaptchaRequired": "请输入图形验证码。",
    "webRejected": "学校未完成网页登录，请刷新后重试或改用 i大工同款登录。",
    "passwordLength": "密码过长，请检查后重试。",
    "captchaImage": "验证码图片加载失败，请重试。",
    "captcha": "验证码错误或已失效，请重新输入。",
    "smsSent": "短信已发送，请稍后再试。",
    "smsFrequent": "短信获取过于频繁，请稍后再试。",
    "smsLimit": "已达到今日短信发送上限。",
    "smsUnbound": "账号未绑定手机号。",
    "smsFailed": "未能发送短信，请稍后重试。",
    "smsCaptcha": "图形验证码错误，请重新输入。",
    "sms": "短信验证码有误，请重新输入。",
    "device": "设备确认未通过，请重试。",
}


class AuthError(Exception):
    def __init__(self, reason, *, unavailable=False):
        self.reason = reason
        self.unavailable = unavailable
        super().__init__(PROMPTS[reason])

    def feedback(self, signed_in):
        reason = "verification" if signed_in and self.reason == "whistle" else self.reason
        relogin = reason in {"reauthenticate", "damaged"} or signed_in and reason == "whistleExpired"
        return PROMPTS[reason], relogin

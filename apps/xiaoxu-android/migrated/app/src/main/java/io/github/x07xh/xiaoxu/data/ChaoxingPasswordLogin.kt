package io.github.x07xh.xiaoxu.data

import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.URLEncoder
import java.nio.CharBuffer
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Response
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal data class ChaoxingPasswordLoginResult(
    val uid: String,
    val cookies: List<String>
)

internal class ChaoxingPasswordLoginException(
    val code: String,
    message: String
) : Exception(message)

/**
 * The official Chaoxing password endpoint used by the reference client.
 *
 * Credentials are encrypted for the official form request, used only in memory,
 * and never sent to the Xiaoxu backend. The server's Set-Cookie values are
 * returned only after a successful response and UID-cookie check; the caller
 * places them in this app's existing WebView CookieManager.
 *
 * We intentionally omit flags that could suppress or alter a second-factor
 * challenge. If the endpoint requests verification, the caller must fall back
 * to the official login page.
 */
internal object ChaoxingPasswordLoginProtocol {
    const val LOGIN_URL = "https://passport2.chaoxing.com/fanyalogin"
    const val COOKIE_URL = "https://passport2.chaoxing.com/"
    private val keyBytes = "u2oh6Vu^HWe4_AES".toByteArray(StandardCharsets.UTF_8)
    private val uidNames = setOf("uid", "_uid")

    internal fun encrypt(value: CharArray): String {
        if (value.isEmpty()) throw ChaoxingPasswordLoginException(
            "invalid_credentials", "账号或密码不能为空"
        )
        val encoded = try {
            StandardCharsets.UTF_8.newEncoder().encode(CharBuffer.wrap(value))
        } catch (_: Exception) {
            throw ChaoxingPasswordLoginException("invalid_credentials", "登录信息格式无效")
        }
        val plain = ByteArray(encoded.remaining())
        encoded.get(plain)
        try {
            val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
            val key = SecretKeySpec(keyBytes, "AES")
            cipher.init(Cipher.ENCRYPT_MODE, key, IvParameterSpec(keyBytes))
            return Base64.encodeToString(cipher.doFinal(plain), Base64.NO_WRAP)
        } catch (_: Exception) {
            throw ChaoxingPasswordLoginException("crypto_unavailable", "无法准备学习通官方登录请求")
        } finally {
            plain.fill(0)
            if (encoded.hasArray()) encoded.array().fill(0)
        }
    }

    internal fun buildForm(username: String, password: CharArray): ByteArray {
        val account = username.trim()
        if (account.isEmpty() || account.length > 128 || password.isEmpty() || password.size > 512) {
            throw ChaoxingPasswordLoginException("invalid_credentials", "账号或密码格式无效")
        }
        val accountChars = account.toCharArray()
        val encryptedAccount = try {
            encrypt(accountChars)
        } finally {
            accountChars.fill('\u0000')
        }
        val encryptedPassword = encrypt(password)
        val fields = linkedMapOf(
            "fid" to "-1",
            "uname" to encryptedAccount,
            "password" to encryptedPassword,
            "refer" to "https://i.chaoxing.com",
            "t" to "true",
            "validate" to "",
            "independentId" to "0"
        )
        val body = fields.entries.joinToString("&") { (name, value) ->
            URLEncoder.encode(name, "UTF-8") + "=" + URLEncoder.encode(value, "UTF-8")
        }
        return body.toByteArray(StandardCharsets.UTF_8)
    }

    internal fun parseResponse(
        responseCode: Int,
        body: String,
        setCookies: List<String>
    ): ChaoxingPasswordLoginResult {
        if (responseCode !in 200..299) {
            val code = if (responseCode in 300..399 || responseCode == 401 ||
                responseCode == 403 || responseCode == 429) {
                "interactive_login_required"
            } else {
                "upstream_unavailable"
            }
            throw ChaoxingPasswordLoginException(
                code, "学习通未完成账号密码登录，请改用官方网页登录"
            )
        }
        if (body.length > 262144) {
            throw ChaoxingPasswordLoginException("invalid_response", "学习通登录响应过大")
        }
        val json = runCatching { org.json.JSONObject(body) }.getOrNull()
            ?: throw ChaoxingPasswordLoginException(
                "interactive_login_required", "学习通未返回可确认的登录结果，请使用官方网页登录"
            )
        if (!json.optBoolean("status", false)) {
            val upstreamMessage = json.optString("msg2")
                .ifBlank { json.optString("mes") }
                .ifBlank { json.optString("message") }
            val safeMessage = upstreamMessage
                .replace(Regex("<[^>]*>"), " ")
                .replace(Regex("[\\p{Cntrl}]"), " ")
                .replace(Regex("\\s+"), " ")
                .trim()
                .take(100)
                .ifBlank { "学习通未确认登录" }
            throw ChaoxingPasswordLoginException("interactive_login_required", safeMessage)
        }
        if (setCookies.size > 40) {
            throw ChaoxingPasswordLoginException("invalid_response", "学习通登录 Cookie 数量异常")
        }
        val accepted = setCookies.filter(::isAllowedCookie)
        val uid = accepted.firstNotNullOfOrNull(::uidFromCookie)
            ?: throw ChaoxingPasswordLoginException(
                "interactive_login_required",
                "学习通已返回登录成功状态，但没有可核验的 UID Cookie；请使用官方网页登录"
            )
        return ChaoxingPasswordLoginResult(uid = uid, cookies = accepted)
    }

    private fun isAllowedCookie(line: String): Boolean {
        if (line.isBlank() || line.length > 5000 || line.any { it == '\r' || it == '\n' || it == '\u0000' }) {
            return false
        }
        val parts = line.split(';')
        val first = parts.firstOrNull()?.trim().orEmpty()
        val equals = first.indexOf('=')
        if (equals <= 0) return false
        val name = first.substring(0, equals).trim()
        val value = first.substring(equals + 1).trim()
        if (!name.matches(Regex("[A-Za-z0-9_-]{1,100}")) ||
            value.length > 3900 || value.any { it.isISOControl() || it == ';' }) return false
        val domainPart = parts.drop(1).firstOrNull {
            it.trim().substringBefore('=').trim().equals("domain", ignoreCase = true)
        }
        val domain = domainPart?.substringAfter('=', "")?.trim()?.removePrefix(".")?.lowercase()
        return domain == null || domain in setOf("chaoxing.com", "passport2.chaoxing.com")
    }

    private fun uidFromCookie(line: String): String? {
        val first = line.substringBefore(';').trim()
        val equals = first.indexOf('=')
        if (equals <= 0) return null
        val name = first.substring(0, equals).trim()
        val value = first.substring(equals + 1).trim().trim('"')
        return value.takeIf {
            name.lowercase() in uidNames && it.matches(Regex("[0-9]{1,24}")) && it.any { digit -> digit != '0' }
        }
    }
}

internal class ChaoxingPasswordLoginClient(
    private val client: OkHttpClient = defaultClient()
) {
    suspend fun login(username: String, password: CharArray): ChaoxingPasswordLoginResult {
        val form = try {
            ChaoxingPasswordLoginProtocol.buildForm(username, password)
        } finally {
            password.fill('\u0000')
        }
        val requestBody = form.toRequestBody(
            "application/x-www-form-urlencoded; charset=UTF-8".toMediaType()
        )
        val request = Request.Builder()
            .url(ChaoxingPasswordLoginProtocol.LOGIN_URL)
            .post(requestBody)
            .header("Accept", "application/json, text/plain, */*")
            .header("Cache-Control", "no-store")
            .header("X-Requested-With", "XMLHttpRequest")
            .header("User-Agent", "Mozilla/5.0 (Linux; Android 12) com.chaoxing.mobile/ChaoXingStudy")
            .build()
        return suspendCancellableCoroutine { continuation ->
            val call = client.newCall(request)
            continuation.invokeOnCancellation {
                call.cancel()
                form.fill(0)
            }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: java.io.IOException) {
                    form.fill(0)
                    if (continuation.isActive) continuation.resumeWithException(
                        ChaoxingPasswordLoginException(
                            "network_failed", "无法连接学习通官方登录服务；可改用官方二维码或网页登录"
                        )
                    )
                }

                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        try {
                            val text = readBounded(it.body?.byteStream())
                            val result = ChaoxingPasswordLoginProtocol.parseResponse(
                                it.code, text, it.headers.values("Set-Cookie")
                            )
                            if (continuation.isActive) continuation.resume(result)
                        } catch (e: ChaoxingPasswordLoginException) {
                            if (continuation.isActive) continuation.resumeWithException(e)
                        } catch (_: Exception) {
                            if (continuation.isActive) continuation.resumeWithException(
                                ChaoxingPasswordLoginException(
                                    "invalid_response", "学习通登录响应无法识别；请使用官方网页登录"
                                )
                            )
                        } finally {
                            form.fill(0)
                        }
                    }
                }
            })
        }
    }

    private fun readBounded(input: InputStream?): String {
        if (input == null) return ""
        val output = ByteArrayOutputStream()
        input.use {
            val buffer = ByteArray(8192)
            while (true) {
                val count = it.read(buffer)
                if (count < 0) break
                if (output.size() + count > 262144) {
                    throw ChaoxingPasswordLoginException("invalid_response", "学习通登录响应过大")
                }
                output.write(buffer, 0, count)
            }
        }
        return output.toString("UTF-8")
    }

    companion object {
        private fun defaultClient() = OkHttpClient.Builder()
            .cookieJar(CookieJar.NO_COOKIES)
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .build()
    }
}

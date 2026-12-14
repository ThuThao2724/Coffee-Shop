package com.coffeeshop.userservice.dto;

import com.fasterxml.jackson.annotation.JsonInclude;
import lombok.AllArgsConstructor;
import lombok.Data;

@Data
@AllArgsConstructor
public class OtpResponse {
    private String message;
    private String maskedPhone;
    private long expiresIn;
    // Set only for the demo phone numbers (app.otp.demo-phones): the page shows it, no SMS is sent.
    @JsonInclude(JsonInclude.Include.NON_NULL)
    private String demoOtp;

    public OtpResponse(String message, String maskedPhone, long expiresIn) {
        this(message, maskedPhone, expiresIn, null);
    }
}

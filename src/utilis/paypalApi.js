// utilis/paypalApi.js
require('dotenv').config();

// PayPal API configuration
const PAYPAL_BASE_URL = process.env.PAYPAL_ENVIRONMENT === 'production' 
  ? 'https://api-m.paypal.com' 
  : 'https://api-m.sandbox.paypal.com';

// Get PayPal access token
async function getPayPalAccessToken() {
	const auth = Buffer.from(
		`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`
	).toString('base64');

	const response = await fetch(`${PAYPAL_BASE_URL}/v1/oauth2/token`, {
		method: 'POST',
		body: 'grant_type=client_credentials',
		headers: {
			Authorization: `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded',
		},
	});

	const data = await response.json();

	if (!response.ok) {
		console.error('Failed to get PayPal access token:', data);
		throw new Error(
			`PayPal authentication failed: ${data.error_description || data.error}`
		);
	}

	return data.access_token;
}

// Full order details (status, payer, custom_id) for a PayPal order id
async function getPayPalOrder(orderId) {
	const accessToken = await getPayPalAccessToken();
	const response = await fetch(`${PAYPAL_BASE_URL}/v2/checkout/orders/${orderId}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!response.ok) return null;
	return response.json();
}

// A subscription as PayPal has it (status, custom_id, billing_info), or null
async function getPayPalSubscription(subscriptionId) {
	if (!subscriptionId || !/^[A-Za-z0-9-]+$/.test(subscriptionId)) return null;
	const accessToken = await getPayPalAccessToken();
	const response = await fetch(`${PAYPAL_BASE_URL}/v1/billing/subscriptions/${subscriptionId}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!response.ok) return null;
	return response.json();
}

// A payment capture as PayPal has it, or null
async function getPayPalCapture(captureId) {
	if (!captureId || !/^[A-Za-z0-9-]+$/.test(captureId)) return null;
	const accessToken = await getPayPalAccessToken();
	const response = await fetch(`${PAYPAL_BASE_URL}/v2/payments/captures/${captureId}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!response.ok) return null;
	return response.json();
}

/**
 * Check a webhook really came from PayPal. Needs PAYPAL_WEBHOOK_ID (the id
 * of the webhook in the PayPal developer dashboard); without it this returns
 * null ("not checked") and callers rely on re-fetching what the event names
 * from PayPal instead of trusting its body.
 */
async function verifyPayPalWebhook(headers, event) {
	const webhookId = process.env.PAYPAL_WEBHOOK_ID;
	if (!webhookId) return null;
	const accessToken = await getPayPalAccessToken();
	const response = await fetch(`${PAYPAL_BASE_URL}/v1/notifications/verify-webhook-signature`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
		body: JSON.stringify({
			auth_algo: headers['paypal-auth-algo'],
			cert_url: headers['paypal-cert-url'],
			transmission_id: headers['paypal-transmission-id'],
			transmission_sig: headers['paypal-transmission-sig'],
			transmission_time: headers['paypal-transmission-time'],
			webhook_id: webhookId,
			webhook_event: event,
		}),
	});
	if (!response.ok) return false;
	const data = await response.json();
	return data.verification_status === 'SUCCESS';
}

module.exports = {
	PAYPAL_BASE_URL,
	getPayPalAccessToken,
	getPayPalOrder,
	getPayPalSubscription,
	getPayPalCapture,
	verifyPayPalWebhook,
};

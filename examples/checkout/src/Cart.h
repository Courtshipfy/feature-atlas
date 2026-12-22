#pragma once

#include <string>
#include <vector>

struct CartLine
{
	std::string Sku;
	int Quantity;
	int UnitPriceCents;
};

class Cart
{
public:
	void Add(const std::string& Sku, int Quantity, int UnitPriceCents);
	bool Remove(const std::string& Sku, int Quantity);
	void ApplyDiscount(int Percent, int MinimumSubtotalCents);
	int TotalItems() const;
	int SubtotalCents() const;
	int DiscountPercent() const;
	int TotalCents() const;
	const std::vector<CartLine>& Lines() const;

private:
	void RefreshDiscount();
	void ClearDiscount();

	/** Line items currently in the cart; a SKU appears at most once. */
	std::vector<CartLine> Items;
	/** Requested discount percent before eligibility is checked. */
	int DiscountPercentValue = 0;
	/** Minimum subtotal required to keep the discount active. */
	int DiscountThresholdCents = 0;
	/** Whether the latest subtotal still meets the discount threshold. */
	bool DiscountActive = false;
};

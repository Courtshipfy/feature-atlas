#include "Cart.h"

#include <cstddef>

void Cart::Add(const std::string& Sku, int Quantity, int UnitPriceCents)
{
	if (Sku.empty() || Quantity <= 0 || UnitPriceCents < 0)
	{
		return;
	}
	for (CartLine& Line : Items)
	{
		if (Line.Sku == Sku)
		{
			Line.Quantity += Quantity;
			RefreshDiscount();
			return;
		}
	}
	Items.push_back(CartLine{Sku, Quantity, UnitPriceCents});
	RefreshDiscount();
}

bool Cart::Remove(const std::string& Sku, int Quantity)
{
	if (Quantity <= 0)
	{
		return false;
	}
	for (std::size_t Index = 0; Index < Items.size(); ++Index)
	{
		if (Items[Index].Sku != Sku)
		{
			continue;
		}
		if (Items[Index].Quantity > Quantity)
		{
			Items[Index].Quantity -= Quantity;
		}
		else
		{
			Items.erase(Items.begin() + Index);
		}
		RefreshDiscount();
		return true;
	}
	return false;
}

void Cart::ApplyDiscount(int Percent, int MinimumSubtotalCents)
{
	if (Percent <= 0 || Percent > 100 || MinimumSubtotalCents < 0)
	{
		ClearDiscount();
		return;
	}
	DiscountPercentValue = Percent;
	DiscountThresholdCents = MinimumSubtotalCents;
	RefreshDiscount();
}

void Cart::RefreshDiscount()
{
	DiscountActive = DiscountPercentValue > 0 && SubtotalCents() >= DiscountThresholdCents;
}

void Cart::ClearDiscount()
{
	DiscountPercentValue = 0;
	DiscountThresholdCents = 0;
	DiscountActive = false;
}

int Cart::TotalItems() const
{
	int Total = 0;
	for (const CartLine& Line : Items)
	{
		Total += Line.Quantity;
	}
	return Total;
}

int Cart::SubtotalCents() const
{
	int Total = 0;
	for (const CartLine& Line : Items)
	{
		Total += Line.Quantity * Line.UnitPriceCents;
	}
	return Total;
}

int Cart::DiscountPercent() const
{
	if (!DiscountActive)
	{
		return 0;
	}
	return DiscountPercentValue;
}

int Cart::TotalCents() const
{
	const int Subtotal = SubtotalCents();
	const int Percent = DiscountPercent();
	return Subtotal - Subtotal * Percent / 100;
}

const std::vector<CartLine>& Cart::Lines() const
{
	return Items;
}
